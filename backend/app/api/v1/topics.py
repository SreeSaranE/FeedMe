from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.me import _get_or_create_profile
from app.core.auth import AuthenticatedUser, get_current_user
from app.core.errors import AppError
from app.db.base import utc_now
from app.db.models import RssSource, Topic, UserSubscription, UserTopic
from app.db.session import get_db
from app.pipeline.coordinator import (
    cleanup_orphaned_source_articles,
    coordinator,
    identify_sources_needing_work,
)

router = APIRouter(tags=["Topics"])

MAX_TOPICS_PER_USER = 10
MAX_SUBSCRIPTIONS_PER_USER = 50


class TopicItemResponse(BaseModel):
    id: str
    label: str
    icon: str
    sort_order: int
    feed_count: int


class UpdateUserTopicsRequest(BaseModel):
    topic_ids: list[str] = Field(min_length=1, max_length=MAX_TOPICS_PER_USER)
    auto_subscribe_defaults: bool = True


class UpdateUserTopicsResponse(BaseModel):
    selected_topics: list[str]
    added_subscriptions: int
    queued_feeds: int = 0


@router.get("/api/v1/topics", response_model=list[TopicItemResponse])
async def list_topics(
    _current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[TopicItemResponse]:
    rows = (
        await db.execute(
            select(
                Topic.id,
                Topic.label,
                Topic.icon,
                Topic.sort_order,
                func.count(RssSource.id).label("feed_count"),
            )
            .outerjoin(
                RssSource,
                (RssSource.default_topic_id == Topic.id) & (RssSource.is_curated.is_(True)),
            )
            .where(Topic.is_active.is_(True))
            .group_by(Topic.id)
            .order_by(Topic.sort_order.asc(), Topic.id.asc())
        )
    ).all()

    return [
        TopicItemResponse(
            id=row.id,
            label=row.label,
            icon=row.icon,
            sort_order=row.sort_order,
            feed_count=int(row.feed_count),
        )
        for row in rows
    ]


@router.put("/api/v1/me/topics", response_model=UpdateUserTopicsResponse)
async def replace_my_topics(
    payload: UpdateUserTopicsRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> UpdateUserTopicsResponse:
    await _get_or_create_profile(db, current_user)

    # Deduplicate preserving order
    requested_ids = list(dict.fromkeys(tid.strip() for tid in payload.topic_ids if tid.strip()))
    if not requested_ids or len(requested_ids) > MAX_TOPICS_PER_USER:
        raise AppError(
            status_code=400,
            code="VALIDATION_ERROR",
            message=f"Select between 1 and {MAX_TOPICS_PER_USER} topics.",
        )

    valid_topics = set(
        (
            await db.execute(
                select(Topic.id).where(Topic.id.in_(requested_ids), Topic.is_active.is_(True))
            )
        )
        .scalars()
        .all()
    )
    unknown = [tid for tid in requested_ids if tid not in valid_topics]
    if unknown:
        raise AppError(
            status_code=400,
            code="INVALID_TOPIC",
            message="One or more topic IDs are invalid.",
            details={"invalid_topic_ids": unknown},
        )

    existing_rows = (
        await db.execute(select(UserTopic).where(UserTopic.user_id == current_user.id))
    ).scalars().all()
    existing_ids = {row.topic_id for row in existing_rows}
    new_topic_ids = [tid for tid in requested_ids if tid not in existing_ids]

    # Remove deselected topics and disable their default curated feeds for this user
    requested_set = set(requested_ids)
    removed_topic_ids: list[str] = []
    for row in existing_rows:
        if row.topic_id not in requested_set:
            removed_topic_ids.append(row.topic_id)
            await db.delete(row)

    now = utc_now()
    if removed_topic_ids:
        removed_rows = (
            await db.execute(
                select(UserSubscription, RssSource)
                .join(RssSource, RssSource.id == UserSubscription.source_id)
                .where(
                    UserSubscription.user_id == current_user.id,
                    UserSubscription.deleted_at.is_(None),
                    UserSubscription.is_enabled.is_(True),
                    RssSource.default_topic_id.in_(removed_topic_ids),
                    RssSource.is_curated.is_(True),
                    RssSource.is_default_for_topic.is_(True),
                )
            )
        ).all()
        for sub, source in removed_rows:
            sub.is_enabled = False
            sub.updated_at = now
            source.subscriber_count = max(0, source.subscriber_count - 1)
            if source.subscriber_count == 0:
                await cleanup_orphaned_source_articles(db, source)

    # Add newly selected topics
    for tid in new_topic_ids:
        db.add(UserTopic(user_id=current_user.id, topic_id=tid))

    added_subscriptions = 0
    activated_source_ids: list[str] = []
    if payload.auto_subscribe_defaults and new_topic_ids:
        current_sub_count = int(
            (
                await db.execute(
                    select(func.count(UserSubscription.id)).where(
                        UserSubscription.user_id == current_user.id,
                        UserSubscription.deleted_at.is_(None),
                        UserSubscription.is_enabled.is_(True),
                    )
                )
            ).scalar_one()
        )
        remaining_slots = max(0, MAX_SUBSCRIPTIONS_PER_USER - current_sub_count)

        if remaining_slots > 0:
            default_sources = (
                await db.execute(
                    select(RssSource).where(
                        RssSource.default_topic_id.in_(new_topic_ids),
                        RssSource.is_curated.is_(True),
                        RssSource.is_default_for_topic.is_(True),
                    )
                )
            ).scalars().all()

            existing_subs = {
                sub.source_id: sub
                for sub in (
                    await db.execute(
                        select(UserSubscription).where(
                            UserSubscription.user_id == current_user.id,
                            UserSubscription.source_id.in_([s.id for s in default_sources]),
                        )
                    )
                )
                .scalars()
                .all()
            }

            for source in default_sources:
                sub = existing_subs.get(source.id)
                if sub is not None and sub.deleted_at is None and sub.is_enabled:
                    activated_source_ids.append(str(source.id))
                    continue
                if added_subscriptions >= remaining_slots:
                    break
                if sub is None:
                    db.add(
                        UserSubscription(
                            user_id=current_user.id,
                            source_id=source.id,
                            is_enabled=True,
                        )
                    )
                    source.subscriber_count += 1
                    added_subscriptions += 1
                    activated_source_ids.append(str(source.id))
                elif sub.deleted_at is not None or not sub.is_enabled:
                    sub.deleted_at = None
                    sub.is_enabled = True
                    sub.updated_at = now
                    source.subscriber_count += 1
                    added_subscriptions += 1
                    activated_source_ids.append(str(source.id))

    sources_to_queue = await identify_sources_needing_work(db, activated_source_ids)
    await db.commit()
    queued_feeds = coordinator.enqueue_sources(sources_to_queue)
    return UpdateUserTopicsResponse(
        selected_topics=requested_ids,
        added_subscriptions=added_subscriptions,
        queued_feeds=queued_feeds,
    )

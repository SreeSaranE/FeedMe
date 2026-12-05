import asyncio
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.me import _get_or_create_profile
from app.core.auth import AuthenticatedUser, get_current_user
from app.core.errors import AppError
from app.core.rate_limit import SlidingWindowRateLimiter
from app.core.url_safety import hash_url
from app.db.base import utc_now
from app.db.models import RssSource, UserSubscription
from app.db.session import get_db
from app.pipeline.coordinator import (
    adjust_subscriber_count,
    cleanup_orphaned_source_articles,
    coordinator,
    identify_sources_needing_work,
)
from app.services.feed_validator import (
    build_opml_xml,
    parse_opml_urls,
    validate_and_discover_feed,
)

router = APIRouter(tags=["Feeds & Subscriptions"])

MAX_SUBSCRIPTIONS_PER_USER = 50
MAX_CUSTOM_FEEDS_PER_USER = 10
OPML_VALIDATION_CONCURRENCY = 4
custom_feed_rate_limiter = SlidingWindowRateLimiter(max_requests=10, window_seconds=3600.0)
opml_import_rate_limiter = SlidingWindowRateLimiter(max_requests=3, window_seconds=3600.0)


class FeedSourceResponse(BaseModel):
    id: str
    canonical_url: str
    title: str
    site_url: str | None
    icon_url: str | None
    default_topic_id: str | None
    is_curated: bool
    is_default_for_topic: bool
    status: str


class SubscriptionResponse(BaseModel):
    subscription_id: str
    source: FeedSourceResponse
    custom_name: str | None
    is_enabled: bool


class SubscribeCatalogRequest(BaseModel):
    source_id: UUID


class AddCustomFeedRequest(BaseModel):
    url: str = Field(min_length=8, max_length=2048)
    custom_name: str | None = Field(default=None, max_length=160)


class UpdateSubscriptionRequest(BaseModel):
    custom_name: str | None = Field(default=None, max_length=160)
    is_enabled: bool | None = None


class ImportOpmlRequest(BaseModel):
    opml_xml: str = Field(min_length=10, max_length=500_000)


class ImportOpmlResponse(BaseModel):
    added: int
    skipped: int
    invalid: list[str]


def _source_to_response(source: RssSource) -> FeedSourceResponse:
    return FeedSourceResponse(
        id=str(source.id),
        canonical_url=source.canonical_url,
        title=source.title,
        site_url=source.site_url,
        icon_url=source.icon_url,
        default_topic_id=source.default_topic_id,
        is_curated=source.is_curated,
        is_default_for_topic=source.is_default_for_topic,
        status=source.status,
    )


def _sub_to_response(sub: UserSubscription, source: RssSource) -> SubscriptionResponse:
    return SubscriptionResponse(
        subscription_id=str(sub.id),
        source=_source_to_response(source),
        custom_name=sub.custom_name,
        is_enabled=sub.is_enabled,
    )


async def _active_subscription_count(db: AsyncSession, user_id: str) -> int:
    return int(
        (
            await db.execute(
                select(func.count(UserSubscription.id)).where(
                    UserSubscription.user_id == user_id,
                    UserSubscription.deleted_at.is_(None),
                )
            )
        ).scalar_one()
    )


async def _active_custom_feed_count(db: AsyncSession, user_id: str) -> int:
    return int(
        (
            await db.execute(
                select(func.count(UserSubscription.id))
                .join(RssSource, RssSource.id == UserSubscription.source_id)
                .where(
                    UserSubscription.user_id == user_id,
                    UserSubscription.deleted_at.is_(None),
                    RssSource.is_curated.is_(False),
                )
            )
        ).scalar_one()
    )


@router.get("/api/v1/feeds/catalog", response_model=list[FeedSourceResponse])
async def list_feed_catalog(
    topic_id: str | None = Query(default=None),
    q: str | None = Query(default=None, max_length=100),
    _current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[FeedSourceResponse]:
    stmt = select(RssSource).where(RssSource.is_curated.is_(True))
    if topic_id:
        stmt = stmt.where(RssSource.default_topic_id == topic_id)
    if q and q.strip():
        escaped_q = q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped_q}%"
        stmt = stmt.where(
            RssSource.title.ilike(pattern, escape="\\")
            | RssSource.canonical_url.ilike(pattern, escape="\\")
        )

    stmt = stmt.order_by(RssSource.is_default_for_topic.desc(), RssSource.title.asc())
    sources = (await db.execute(stmt)).scalars().all()
    return [_source_to_response(s) for s in sources]


@router.get("/api/v1/subscriptions", response_model=list[SubscriptionResponse])
async def list_subscriptions(
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[SubscriptionResponse]:
    rows = (
        await db.execute(
            select(UserSubscription, RssSource)
            .join(RssSource, RssSource.id == UserSubscription.source_id)
            .where(
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
            )
            .order_by(UserSubscription.is_enabled.desc(), RssSource.title.asc())
        )
    ).all()
    return [_sub_to_response(sub, src) for sub, src in rows]


@router.post("/api/v1/subscriptions", response_model=SubscriptionResponse, status_code=201)
async def subscribe_to_source(
    payload: SubscribeCatalogRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionResponse:
    await _get_or_create_profile(db, current_user)

    source = (
        await db.execute(select(RssSource).where(RssSource.id == str(payload.source_id)))
    ).scalar_one_or_none()
    if source is None:
        raise AppError(status_code=404, code="NOT_FOUND", message="Feed source not found.")

    existing = (
        await db.execute(
            select(UserSubscription).where(
                UserSubscription.user_id == current_user.id,
                UserSubscription.source_id == source.id,
            )
        )
    ).scalar_one_or_none()

    if existing is not None and existing.deleted_at is None:
        raise AppError(
            status_code=409,
            code="ALREADY_SUBSCRIBED",
            message="You are already subscribed to this feed.",
        )

    if await _active_subscription_count(db, current_user.id) >= MAX_SUBSCRIPTIONS_PER_USER:
        raise AppError(
            status_code=400,
            code="SUBSCRIPTION_LIMIT_REACHED",
            message=f"Maximum of {MAX_SUBSCRIPTIONS_PER_USER} active subscriptions reached.",
        )

    if existing is not None:
        existing.deleted_at = None
        existing.is_enabled = True
        existing.updated_at = utc_now()
        sub = existing
    else:
        sub = UserSubscription(
            user_id=current_user.id,
            source_id=source.id,
            is_enabled=True,
        )
        db.add(sub)

    await adjust_subscriber_count(db, str(source.id), 1)
    sources_to_queue = await identify_sources_needing_work(db, [str(source.id)])
    await db.commit()
    await db.refresh(sub)
    await db.refresh(source)
    coordinator.enqueue_sources(sources_to_queue)
    return _sub_to_response(sub, source)


@router.post("/api/v1/feeds/custom", response_model=SubscriptionResponse, status_code=201)
async def add_custom_feed(
    payload: AddCustomFeedRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionResponse:
    custom_feed_rate_limiter.enforce(current_user.id)
    await _get_or_create_profile(db, current_user)

    if await _active_subscription_count(db, current_user.id) >= MAX_SUBSCRIPTIONS_PER_USER:
        raise AppError(
            status_code=400,
            code="SUBSCRIPTION_LIMIT_REACHED",
            message=f"Maximum of {MAX_SUBSCRIPTIONS_PER_USER} active subscriptions reached.",
        )

    validated = await validate_and_discover_feed(payload.url)
    u_hash = hash_url(validated.canonical_url)

    source = (
        await db.execute(select(RssSource).where(RssSource.url_hash == u_hash))
    ).scalar_one_or_none()

    if source is None:
        if await _active_custom_feed_count(db, current_user.id) >= MAX_CUSTOM_FEEDS_PER_USER:
            raise AppError(
                status_code=400,
                code="CUSTOM_FEED_LIMIT_REACHED",
                message=f"Maximum of {MAX_CUSTOM_FEEDS_PER_USER} custom feeds reached.",
            )
        source = RssSource(
            canonical_url=validated.canonical_url,
            url_hash=u_hash,
            title=validated.title,
            site_url=validated.site_url,
            icon_url=validated.icon_url,
            is_curated=False,
            is_default_for_topic=False,
            is_mixed_topic=True,
            created_by_user_id=current_user.id,
        )
        try:
            async with db.begin_nested():
                db.add(source)
                await db.flush()
        except IntegrityError:
            source = (
                await db.execute(select(RssSource).where(RssSource.url_hash == u_hash))
            ).scalar_one()
    elif not source.is_curated:
        # Check custom feed cap if subscribing to an existing non-curated source
        existing_sub = (
            await db.execute(
                select(UserSubscription).where(
                    UserSubscription.user_id == current_user.id,
                    UserSubscription.source_id == source.id,
                )
            )
        ).scalar_one_or_none()
        if existing_sub is None or existing_sub.deleted_at is not None:
            if await _active_custom_feed_count(db, current_user.id) >= MAX_CUSTOM_FEEDS_PER_USER:
                raise AppError(
                    status_code=400,
                    code="CUSTOM_FEED_LIMIT_REACHED",
                    message=f"Maximum of {MAX_CUSTOM_FEEDS_PER_USER} custom feeds reached.",
                )

    existing = (
        await db.execute(
            select(UserSubscription).where(
                UserSubscription.user_id == current_user.id,
                UserSubscription.source_id == source.id,
            )
        )
    ).scalar_one_or_none()

    if existing is not None and existing.deleted_at is None:
        raise AppError(
            status_code=409,
            code="ALREADY_SUBSCRIBED",
            message="You are already subscribed to this feed.",
        )

    cleaned_name = payload.custom_name.strip() if payload.custom_name else None
    if existing is not None:
        existing.deleted_at = None
        existing.is_enabled = True
        existing.custom_name = cleaned_name or existing.custom_name
        existing.updated_at = utc_now()
        sub = existing
    else:
        sub = UserSubscription(
            user_id=current_user.id,
            source_id=source.id,
            custom_name=cleaned_name or None,
            is_enabled=True,
        )
        db.add(sub)

    await adjust_subscriber_count(db, str(source.id), 1)
    sources_to_queue = await identify_sources_needing_work(db, [str(source.id)])
    await db.commit()
    await db.refresh(sub)
    await db.refresh(source)
    coordinator.enqueue_sources(sources_to_queue)
    return _sub_to_response(sub, source)


@router.patch(
    "/api/v1/subscriptions/{subscription_id}",
    response_model=SubscriptionResponse,
)
async def update_subscription(
    subscription_id: UUID,
    payload: UpdateSubscriptionRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> SubscriptionResponse:
    row = (
        await db.execute(
            select(UserSubscription, RssSource)
            .join(RssSource, RssSource.id == UserSubscription.source_id)
            .where(
                UserSubscription.id == str(subscription_id),
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
            )
        )
    ).one_or_none()

    if row is None:
        raise AppError(status_code=404, code="NOT_FOUND", message="Subscription not found.")

    sub, source = row
    updates = payload.model_dump(exclude_unset=True)

    if "custom_name" in updates:
        raw = updates["custom_name"]
        sub.custom_name = raw.strip() if isinstance(raw, str) and raw.strip() else None

    enabling_source = False
    if "is_enabled" in updates and updates["is_enabled"] is not None:
        new_enabled = bool(updates["is_enabled"])
        if new_enabled != sub.is_enabled:
            sub.is_enabled = new_enabled
            if new_enabled:
                await adjust_subscriber_count(db, str(source.id), 1)
                enabling_source = True
            else:
                new_count = await adjust_subscriber_count(db, str(source.id), -1)
                if new_count == 0:
                    await cleanup_orphaned_source_articles(
                        db, source, known_subscriber_count=new_count
                    )

    if updates:
        sub.updated_at = utc_now()
        sources_to_queue = (
            await identify_sources_needing_work(db, [str(source.id)])
            if enabling_source
            else []
        )
        await db.commit()
        await db.refresh(sub)
        await db.refresh(source)
        if sources_to_queue:
            coordinator.enqueue_sources(sources_to_queue)

    return _sub_to_response(sub, source)


@router.delete("/api/v1/subscriptions/{subscription_id}")
async def delete_subscription(
    subscription_id: UUID,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, str]:
    row = (
        await db.execute(
            select(UserSubscription, RssSource)
            .join(RssSource, RssSource.id == UserSubscription.source_id)
            .where(
                UserSubscription.id == str(subscription_id),
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
            )
        )
    ).one_or_none()

    if row is None:
        raise AppError(status_code=404, code="NOT_FOUND", message="Subscription not found.")

    sub, source = row
    now = utc_now()
    new_count: int | None = None
    if sub.is_enabled:
        new_count = await adjust_subscriber_count(db, str(source.id), -1)
    sub.is_enabled = False
    sub.deleted_at = now
    sub.updated_at = now
    if new_count == 0 or (new_count is None and source.subscriber_count == 0):
        await cleanup_orphaned_source_articles(
            db, source, known_subscriber_count=0
        )

    await db.commit()
    return {"status": "deleted"}


@router.post("/api/v1/subscriptions/import-opml", response_model=ImportOpmlResponse)
async def import_opml(
    payload: ImportOpmlRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ImportOpmlResponse:
    opml_import_rate_limiter.enforce(current_user.id)
    await _get_or_create_profile(db, current_user)
    entries = parse_opml_urls(payload.opml_xml, max_urls=MAX_SUBSCRIPTIONS_PER_USER)

    active_total = await _active_subscription_count(db, current_user.id)
    active_custom = await _active_custom_feed_count(db, current_user.id)

    if active_total >= MAX_SUBSCRIPTIONS_PER_USER:
        return ImportOpmlResponse(added=0, skipped=len(entries), invalid=[])

    sem = asyncio.Semaphore(OPML_VALIDATION_CONCURRENCY)

    async def _validate_one(
        raw_url: str,
        custom_title: str | None,
        http_client: httpx.AsyncClient,
    ):
        async with sem:
            try:
                validated = await validate_and_discover_feed(raw_url, client=http_client)
                return raw_url, custom_title, validated
            except AppError:
                return raw_url, custom_title, None

    async with httpx.AsyncClient(
        follow_redirects=False,
        timeout=httpx.Timeout(15.0),
        limits=httpx.Limits(max_connections=8, max_keepalive_connections=4),
    ) as http_client:
        validated_results = await asyncio.gather(
            *(
                _validate_one(raw_url, custom_title, http_client)
                for raw_url, custom_title in entries
            )
        )

    added = 0
    skipped = 0
    invalid: list[str] = []
    added_source_ids: list[str] = []
    seen_canonical_hashes: set[str] = set()

    for raw_url, custom_title, validated in validated_results:
        if active_total >= MAX_SUBSCRIPTIONS_PER_USER:
            skipped += 1
            continue

        if validated is None:
            invalid.append(raw_url)
            continue

        u_hash = hash_url(validated.canonical_url)
        if u_hash in seen_canonical_hashes:
            skipped += 1
            continue
        seen_canonical_hashes.add(u_hash)
        source = (
            await db.execute(select(RssSource).where(RssSource.url_hash == u_hash))
        ).scalar_one_or_none()

        existing: UserSubscription | None = None
        if source is not None:
            existing = (
                await db.execute(
                    select(UserSubscription).where(
                        UserSubscription.user_id == current_user.id,
                        UserSubscription.source_id == source.id,
                    )
                )
            ).scalar_one_or_none()
            if existing is not None and existing.deleted_at is None:
                skipped += 1
                continue

        if source is None:
            if active_custom >= MAX_CUSTOM_FEEDS_PER_USER:
                skipped += 1
                continue
            source = RssSource(
                canonical_url=validated.canonical_url,
                url_hash=u_hash,
                title=validated.title,
                site_url=validated.site_url,
                icon_url=validated.icon_url,
                is_curated=False,
                is_default_for_topic=False,
                is_mixed_topic=True,
                created_by_user_id=current_user.id,
            )
            try:
                async with db.begin_nested():
                    db.add(source)
                    await db.flush()
            except IntegrityError:
                source = (
                    await db.execute(select(RssSource).where(RssSource.url_hash == u_hash))
                ).scalar_one()
            active_custom += 1
        elif not source.is_curated:
            if active_custom >= MAX_CUSTOM_FEEDS_PER_USER:
                skipped += 1
                continue
            active_custom += 1

        cleaned_title = (
            custom_title.strip()[:160] if custom_title and custom_title.strip() else None
        )
        if existing is not None:
            existing.deleted_at = None
            existing.is_enabled = True
            existing.custom_name = cleaned_title or existing.custom_name
            existing.updated_at = utc_now()
        else:
            db.add(
                UserSubscription(
                    user_id=current_user.id,
                    source_id=source.id,
                    custom_name=cleaned_title,
                    is_enabled=True,
                )
            )

        await adjust_subscriber_count(db, str(source.id), 1)
        active_total += 1
        added += 1
        added_source_ids.append(str(source.id))

    sources_to_queue = await identify_sources_needing_work(db, added_source_ids)
    await db.commit()
    coordinator.enqueue_sources(sources_to_queue)
    return ImportOpmlResponse(added=added, skipped=skipped, invalid=invalid)


@router.get("/api/v1/subscriptions/export-opml")
async def export_opml(
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    rows = (
        await db.execute(
            select(UserSubscription, RssSource)
            .join(RssSource, RssSource.id == UserSubscription.source_id)
            .where(
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
            )
            .order_by(RssSource.title.asc())
        )
    ).all()

    xml_str = build_opml_xml(
        [(sub.custom_name or src.title, src.canonical_url, src.site_url) for sub, src in rows]
    )
    return Response(
        content=xml_str,
        media_type="application/xml",
        headers={"Content-Disposition": 'attachment; filename="feedme-subscriptions.opml"'},
    )

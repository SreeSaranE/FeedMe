from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import (
    AuthenticatedUser,
    delete_supabase_auth_user,
    get_current_user,
)
from app.db.base import utc_now
from app.db.models import RssSource, UserProfile, UserSubscription, UserTopic
from app.db.session import get_db
from app.pipeline.coordinator import cleanup_orphaned_source_articles
from app.services.profile_service import active_subscription_count, get_or_create_profile

router = APIRouter(prefix="/api/v1/me", tags=["Account"])


class UserProfileResponse(BaseModel):
    id: str
    email: str
    display_name: str | None
    avatar_url: str | None
    onboarding_completed: bool
    auto_sync_on_start: bool
    retention_days: int
    selected_topics: list[str]
    subscription_count: int


class UserProfileUpdateRequest(BaseModel):
    display_name: str | None = Field(default=None, max_length=120)
    onboarding_completed: bool | None = None
    auto_sync_on_start: bool | None = None
    retention_days: int | None = Field(default=None, ge=7, le=90)


class AccountDeletedResponse(BaseModel):
    status: str = "deleted"


def _to_response(
    profile: UserProfile,
    *,
    selected_topics: list[str] | None = None,
    subscription_count: int = 0,
) -> UserProfileResponse:
    return UserProfileResponse(
        id=str(profile.id),
        email=profile.email,
        display_name=profile.display_name,
        avatar_url=profile.avatar_url,
        onboarding_completed=profile.onboarding_completed,
        auto_sync_on_start=profile.auto_sync_on_start,
        retention_days=profile.retention_days,
        selected_topics=selected_topics or [],
        subscription_count=subscription_count,
    )


async def _build_profile_response(
    db: AsyncSession,
    profile: UserProfile,
) -> UserProfileResponse:
    selected_topics = list(
        (
            await db.execute(
                select(UserTopic.topic_id)
                .where(UserTopic.user_id == profile.id)
                .order_by(UserTopic.created_at.asc())
            )
        )
        .scalars()
        .all()
    )
    subscription_count = await active_subscription_count(db, str(profile.id))
    return _to_response(
        profile,
        selected_topics=selected_topics,
        subscription_count=subscription_count,
    )


@router.get("", response_model=UserProfileResponse)
async def get_me(
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> UserProfileResponse:
    profile = await get_or_create_profile(db, current_user)
    return await _build_profile_response(db, profile)


@router.patch("", response_model=UserProfileResponse)
async def update_me(
    payload: UserProfileUpdateRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> UserProfileResponse:
    profile = await get_or_create_profile(db, current_user)
    updates = payload.model_dump(exclude_unset=True)

    if "display_name" in updates:
        raw_name = updates["display_name"]
        cleaned = raw_name.strip() if isinstance(raw_name, str) else ""
        profile.display_name = cleaned or None
    if "onboarding_completed" in updates and updates["onboarding_completed"] is not None:
        profile.onboarding_completed = updates["onboarding_completed"]
    if "auto_sync_on_start" in updates and updates["auto_sync_on_start"] is not None:
        profile.auto_sync_on_start = updates["auto_sync_on_start"]
    if "retention_days" in updates and updates["retention_days"] is not None:
        profile.retention_days = updates["retention_days"]

    if updates:
        profile.updated_at = utc_now()
        await db.commit()
        await db.refresh(profile)

    return await _build_profile_response(db, profile)


@router.delete("", response_model=AccountDeletedResponse)
async def delete_me(
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> AccountDeletedResponse:
    # Capture active subscribed sources in a read-only query, then end the DB transaction
    # before calling Supabase Auth Admin API so Supabase's ON DELETE CASCADE on auth.users
    # does not deadlock against uncommitted row locks on public.user_profiles.
    active_source_ids = [
        str(sid)
        for sid in (
            await db.execute(
                select(UserSubscription.source_id).where(
                    UserSubscription.user_id == current_user.id,
                    UserSubscription.deleted_at.is_(None),
                    UserSubscription.is_enabled.is_(True),
                )
            )
        )
        .scalars()
        .all()
    ]
    await db.commit()

    await delete_supabase_auth_user(current_user.id)

    # In non-Supabase environments (no auth.users FK cascade), remove the local profile too.
    profile = (
        await db.execute(select(UserProfile).where(UserProfile.id == current_user.id))
    ).scalar_one_or_none()
    if profile is not None:
        await db.delete(profile)
        await db.flush()

    if active_source_ids:
        # Recalculate subscriber_count from remaining active subscriptions so concurrent
        # DELETE /api/v1/me calls cannot double-decrement shared sources.
        actual_count_subq = (
            select(func.count(UserSubscription.id))
            .where(
                UserSubscription.source_id == RssSource.id,
                UserSubscription.deleted_at.is_(None),
                UserSubscription.is_enabled.is_(True),
            )
            .correlate(RssSource)
            .scalar_subquery()
        )
        await db.execute(
            update(RssSource)
            .where(RssSource.id.in_(active_source_ids))
            .values(subscriber_count=actual_count_subq, updated_at=utc_now())
            .execution_options(synchronize_session=False)
        )
        zero_sources = (
            await db.execute(
                select(RssSource).where(
                    RssSource.id.in_(active_source_ids),
                    RssSource.subscriber_count == 0,
                )
            )
        ).scalars().all()
        for source in zero_sources:
            await cleanup_orphaned_source_articles(db, source, known_subscriber_count=0)

    await db.commit()
    return AccountDeletedResponse(status="deleted")

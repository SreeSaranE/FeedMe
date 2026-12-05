from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import (
    AuthenticatedUser,
    delete_supabase_auth_user,
    get_current_user,
)
from app.db.base import utc_now
from app.db.models import RssSource, UserProfile, UserSubscription, UserTopic
from app.db.session import get_db
from app.pipeline.coordinator import adjust_subscriber_count, cleanup_orphaned_source_articles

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


async def _get_or_create_profile(
    db: AsyncSession,
    current_user: AuthenticatedUser,
) -> UserProfile:
    """Fetch existing profile or auto-provision one on first authenticated request."""
    result = await db.execute(select(UserProfile).where(UserProfile.id == current_user.id))
    profile = result.scalar_one_or_none()
    if profile is not None:
        # Keep email synced if the user changed it in Supabase Auth
        if profile.email != current_user.email:
            profile.email = current_user.email
            profile.updated_at = utc_now()
            await db.commit()
            await db.refresh(profile)
        return profile

    profile = UserProfile(
        id=current_user.id,
        email=current_user.email,
        display_name=current_user.display_name,
        avatar_url=current_user.avatar_url,
    )
    db.add(profile)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        result = await db.execute(select(UserProfile).where(UserProfile.id == current_user.id))
        profile = result.scalar_one()
    else:
        await db.refresh(profile)
    return profile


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
    subscription_count = int(
        (
            await db.execute(
                select(func.count(UserSubscription.id)).where(
                    UserSubscription.user_id == profile.id,
                    UserSubscription.deleted_at.is_(None),
                )
            )
        ).scalar_one()
    )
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
    profile = await _get_or_create_profile(db, current_user)
    return await _build_profile_response(db, profile)


@router.patch("", response_model=UserProfileResponse)
async def update_me(
    payload: UserProfileUpdateRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> UserProfileResponse:
    profile = await _get_or_create_profile(db, current_user)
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
    result = await db.execute(select(UserProfile).where(UserProfile.id == current_user.id))
    profile = result.scalar_one_or_none()
    if profile is not None:
        # Decrement subscriber counts for the user's active enabled feeds before cascade delete
        active_sources = (
            await db.execute(
                select(RssSource)
                .join(UserSubscription, UserSubscription.source_id == RssSource.id)
                .where(
                    UserSubscription.user_id == current_user.id,
                    UserSubscription.deleted_at.is_(None),
                    UserSubscription.is_enabled.is_(True),
                )
            )
        ).scalars().all()

        await db.delete(profile)
        await db.flush()

        for source in active_sources:
            new_count = await adjust_subscriber_count(db, str(source.id), -1)
            if new_count == 0:
                await cleanup_orphaned_source_articles(
                    db, source, known_subscriber_count=new_count
                )

    try:
        await delete_supabase_auth_user(current_user.id)
    except Exception:
        await db.rollback()
        raise

    await db.commit()
    return AccountDeletedResponse(status="deleted")

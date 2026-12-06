from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthenticatedUser
from app.db.base import utc_now
from app.db.models import RssSource, UserProfile, UserSubscription

MAX_TOPICS_PER_USER = 10
MAX_SUBSCRIPTIONS_PER_USER = 50
MAX_CUSTOM_FEEDS_PER_USER = 10


async def get_or_create_profile(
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


async def active_subscription_count(db: AsyncSession, user_id: str) -> int:
    """Return count of non-deleted subscriptions for a user."""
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


async def active_custom_feed_count(db: AsyncSession, user_id: str) -> int:
    """Return count of non-deleted custom (non-curated) subscriptions for a user."""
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

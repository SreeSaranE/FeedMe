from datetime import UTC, datetime
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import and_, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthenticatedUser, get_current_user
from app.db.base import utc_now
from app.db.models import Article, UserArticleState, UserSubscription
from app.db.session import get_db
from app.services.profile_service import get_or_create_profile

router = APIRouter(prefix="/api/v1/article-states", tags=["Article States"])


class ArticleStateUpdateItem(BaseModel):
    article_id: UUID
    is_read: bool | None = None
    is_bookmarked: bool | None = None
    client_updated_at: datetime | None = None


class BatchArticleStateRequest(BaseModel):
    updates: list[ArticleStateUpdateItem] = Field(min_length=1, max_length=100)


class BatchArticleStateResponse(BaseModel):
    applied: int
    server_time: datetime


def _ensure_utc(dt: datetime | None, fallback: datetime) -> datetime:
    if dt is None:
        return fallback
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


@router.post("/batch", response_model=BatchArticleStateResponse)
async def batch_upsert_article_states(
    payload: BatchArticleStateRequest,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> BatchArticleStateResponse:
    """Idempotent batch upsert of read/bookmark states using last-write-wins."""
    await get_or_create_profile(db, current_user)
    now = utc_now()

    article_ids = list({str(item.article_id) for item in payload.updates})
    # Restrict mutations to articles in the user's active subscriptions or existing state rows
    # to prevent bookmarking/reading arbitrary articles from other users' private feeds.
    valid_ids = set(
        (
            await db.execute(
                select(Article.id)
                .outerjoin(
                    UserSubscription,
                    and_(
                        UserSubscription.source_id == Article.source_id,
                        UserSubscription.user_id == current_user.id,
                        UserSubscription.deleted_at.is_(None),
                    ),
                )
                .outerjoin(
                    UserArticleState,
                    and_(
                        UserArticleState.article_id == Article.id,
                        UserArticleState.user_id == current_user.id,
                    ),
                )
                .where(
                    Article.id.in_(article_ids),
                    or_(
                        UserSubscription.id.is_not(None),
                        UserArticleState.article_id.is_not(None),
                    ),
                )
            )
        )
        .scalars()
        .all()
    )

    for attempt in range(2):
        existing_states = {
            str(s.article_id): s
            for s in (
                await db.execute(
                    select(UserArticleState).where(
                        UserArticleState.user_id == current_user.id,
                        UserArticleState.article_id.in_(valid_ids),
                    )
                )
            )
            .scalars()
            .all()
        }

        applied = 0
        for item in payload.updates:
            art_id = str(item.article_id)
            if art_id not in valid_ids:
                continue

            # Clamp future-skewed client timestamps to server time to prevent LWW lockout
            client_ts = min(_ensure_utc(item.client_updated_at, now), now)
            state = existing_states.get(art_id)

            if state is None:
                state = UserArticleState(
                    user_id=current_user.id,
                    article_id=art_id,
                    is_read=bool(item.is_read) if item.is_read is not None else False,
                    read_at=client_ts if item.is_read else None,
                    is_bookmarked=(
                        bool(item.is_bookmarked) if item.is_bookmarked is not None else False
                    ),
                    bookmarked_at=client_ts if item.is_bookmarked else None,
                    client_updated_at=client_ts,
                    updated_at=now,
                )
                db.add(state)
                existing_states[art_id] = state
                applied += 1
                continue

            existing_client_ts = _ensure_utc(state.client_updated_at or state.updated_at, now)
            if client_ts < existing_client_ts:
                # Older offline mutation loses to newer client/server state
                continue

            changed = False
            if item.is_read is not None and item.is_read != state.is_read:
                state.is_read = item.is_read
                state.read_at = client_ts if item.is_read else None
                changed = True
            if item.is_bookmarked is not None and item.is_bookmarked != state.is_bookmarked:
                state.is_bookmarked = item.is_bookmarked
                state.bookmarked_at = client_ts if item.is_bookmarked else None
                changed = True

            if changed or client_ts > existing_client_ts:
                state.client_updated_at = client_ts
                # Always advance updated_at to server receive time so delayed offline
                # uploads are never missed by other devices' incremental sync cursors.
                state.updated_at = now
                applied += 1

        try:
            await db.commit()
            return BatchArticleStateResponse(applied=applied, server_time=utc_now())
        except IntegrityError:
            await db.rollback()
            if attempt == 1:
                raise

    return BatchArticleStateResponse(applied=0, server_time=utc_now())

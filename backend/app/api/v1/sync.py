from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.articles import decode_cursor, encode_cursor
from app.core.auth import AuthenticatedUser, get_current_user
from app.db.base import utc_now
from app.db.models import (
    Article,
    ArticleSummary,
    RssSource,
    UserArticleState,
    UserSubscription,
)
from app.db.session import get_db

router = APIRouter(prefix="/api/v1/sync", tags=["Sync"])

INITIAL_SYNC_LOOKBACK_DAYS = 14


class SyncSubscriptionItem(BaseModel):
    id: str
    source_id: str
    title: str
    custom_name: str | None
    icon_url: str | None
    default_topic_id: str | None
    is_enabled: bool
    status: str
    deleted_at: datetime | None
    updated_at: datetime


class SyncArticleItem(BaseModel):
    id: str
    source_id: str
    source_name: str
    title: str
    canonical_url: str
    published_at: datetime
    image_url: str | None
    category: str | None
    bullet_summary: list[str]
    significance: str
    updated_at: datetime


class SyncArticleStateItem(BaseModel):
    article_id: str
    is_read: bool
    is_bookmarked: bool
    updated_at: datetime


class SyncResponse(BaseModel):
    server_time: datetime
    has_more: bool
    next_cursor: str | None
    subscriptions: list[SyncSubscriptionItem]
    articles: list[SyncArticleItem]
    article_states: list[SyncArticleStateItem]


@router.get("", response_model=SyncResponse)
async def incremental_sync(
    since: datetime | None = Query(default=None),
    cursor: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=100),
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> SyncResponse:
    """Return incremental deltas for subscriptions, articles, and user read/bookmark states."""
    server_time = utc_now()
    since_utc: datetime | None = None
    if since is not None:
        since_utc = since.replace(tzinfo=UTC) if since.tzinfo is None else since.astimezone(UTC)

    # 1. Subscriptions (include tombstones on delta sync; omit deleted on initial sync)
    sub_stmt = (
        select(UserSubscription, RssSource)
        .join(RssSource, RssSource.id == UserSubscription.source_id)
        .where(UserSubscription.user_id == current_user.id)
    )
    if since_utc is not None:
        sub_stmt = sub_stmt.where(UserSubscription.updated_at >= since_utc)
    else:
        sub_stmt = sub_stmt.where(UserSubscription.deleted_at.is_(None))
    sub_rows = list((await db.execute(sub_stmt)).all())

    # 2. Summarized articles for user's active enabled subscriptions (keyset paginated)
    article_cutoff = since_utc or (server_time - timedelta(days=INITIAL_SYNC_LOOKBACK_DAYS))
    art_stmt = (
        select(Article, ArticleSummary, RssSource, UserSubscription)
        .join(ArticleSummary, ArticleSummary.article_id == Article.id)
        .join(RssSource, RssSource.id == Article.source_id)
        .join(
            UserSubscription,
            and_(
                UserSubscription.source_id == Article.source_id,
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
                UserSubscription.is_enabled.is_(True),
            ),
        )
        .where(
            Article.summary_status == "completed",
            ArticleSummary.is_substantive.is_(True),
            Article.updated_at >= article_cutoff,
        )
    )

    if cursor:
        c_ts, c_id = decode_cursor(cursor)
        art_stmt = art_stmt.where(
            or_(
                Article.updated_at < c_ts,
                and_(Article.updated_at == c_ts, Article.id < c_id),
            )
        )

    art_stmt = art_stmt.order_by(Article.updated_at.desc(), Article.id.desc()).limit(limit + 1)
    art_rows = list((await db.execute(art_stmt)).all())

    has_more = len(art_rows) > limit
    page_art_rows = art_rows[:limit]
    next_cursor: str | None = None
    if has_more and page_art_rows:
        last_art = page_art_rows[-1][0]
        next_cursor = encode_cursor(last_art.updated_at, str(last_art.id))

    # 3. User article states changed since `since`
    state_stmt = select(UserArticleState).where(UserArticleState.user_id == current_user.id)
    if since_utc is not None:
        state_stmt = state_stmt.where(UserArticleState.updated_at >= since_utc)
    state_rows = list((await db.execute(state_stmt)).scalars().all())

    return SyncResponse(
        server_time=server_time,
        has_more=has_more,
        next_cursor=next_cursor,
        subscriptions=[
            SyncSubscriptionItem(
                id=str(sub.id),
                source_id=str(sub.source_id),
                title=src.title,
                custom_name=sub.custom_name,
                icon_url=src.icon_url,
                default_topic_id=src.default_topic_id,
                is_enabled=sub.is_enabled,
                status=src.status,
                deleted_at=sub.deleted_at,
                updated_at=sub.updated_at,
            )
            for sub, src in sub_rows
        ],
        articles=[
            SyncArticleItem(
                id=str(art.id),
                source_id=str(art.source_id),
                source_name=sub.custom_name or src.title,
                title=art.title,
                canonical_url=art.canonical_url,
                published_at=art.published_at,
                image_url=art.image_url,
                category=summary.category_topic_id,
                bullet_summary=list(summary.bullet_summary),
                significance=summary.significance,
                updated_at=art.updated_at,
            )
            for art, summary, src, sub in page_art_rows
        ],
        article_states=[
            SyncArticleStateItem(
                article_id=str(s.article_id),
                is_read=s.is_read,
                is_bookmarked=s.is_bookmarked,
                updated_at=s.updated_at,
            )
            for s in state_rows
        ],
    )

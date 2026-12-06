from datetime import UTC, datetime, timedelta
from urllib.parse import quote, urlparse

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthenticatedUser, get_current_user
from app.core.pagination import decode_cursor, encode_cursor
from app.core.rate_limit import SlidingWindowRateLimiter
from app.core.url_safety import sanitize_http_url
from app.db.base import utc_now
from app.db.models import (
    Article,
    ArticleSummary,
    RssSource,
    UserArticleState,
    UserSubscription,
)
from app.db.session import get_db
from app.pipeline.coordinator import coordinator, identify_sources_needing_work
from app.pipeline.summarizer import STALE_PROCESSING_MINUTES

router = APIRouter(prefix="/api/v1/sync", tags=["Sync"])

INITIAL_SYNC_LOOKBACK_DAYS = 14
REFRESH_COOLDOWN_SECONDS = 30.0
refresh_rate_limiter = SlidingWindowRateLimiter(
    max_requests=1, window_seconds=REFRESH_COOLDOWN_SECONDS
)


def resolve_feed_icon_url(
    icon_url: str | None,
    site_url: str | None,
    canonical_url: str,
) -> str | None:
    """Return explicit HTTP(S) icon URL or derive a Google Favicon URL from the feed domain."""
    base = (site_url or canonical_url or "").strip()
    sanitized_icon = sanitize_http_url(icon_url, base_url=base or None)
    if sanitized_icon:
        return sanitized_icon
    if not base:
        return None
    parsed = urlparse(base if "://" in base else f"https://{base}")
    host = (parsed.hostname or "").lower().strip()
    if not host or host == "localhost" or host.replace(".", "").isdigit():
        return None
    domain = host[4:] if host.startswith("www.") else host
    return f"https://www.google.com/s2/favicons?domain={quote(domain)}&sz=64"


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


class SyncProcessingStatus(BaseModel):
    is_processing: bool = False
    pending_feeds: int = 0
    pending_articles: int = 0


class SyncResponse(BaseModel):
    server_time: datetime
    has_more: bool
    next_cursor: str | None
    subscriptions: list[SyncSubscriptionItem]
    articles: list[SyncArticleItem]
    article_states: list[SyncArticleStateItem]
    processing: SyncProcessingStatus = SyncProcessingStatus()


class RefreshSyncResponse(BaseModel):
    queued_feeds: int
    is_processing: bool
    rate_limited: bool = False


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

    # 1. Subscriptions (omit on cursor continuation pages; include RssSource metadata updates)
    sub_rows: list[tuple[UserSubscription, RssSource]] = []
    if cursor is None:
        sub_stmt = (
            select(UserSubscription, RssSource)
            .join(RssSource, RssSource.id == UserSubscription.source_id)
            .where(UserSubscription.user_id == current_user.id)
        )
        if since_utc is not None:
            sub_stmt = sub_stmt.where(
                or_(
                    UserSubscription.updated_at >= since_utc,
                    and_(
                        UserSubscription.deleted_at.is_(None),
                        RssSource.updated_at >= since_utc,
                    ),
                )
            )
        else:
            sub_stmt = sub_stmt.where(UserSubscription.deleted_at.is_(None))
        sub_rows = list((await db.execute(sub_stmt)).all())

    # 2. Summarized articles for user's active enabled subscriptions OR bookmarked articles
    # (so bookmarks from disabled/unsubscribed feeds or older than 14d are preserved on sync).
    lookback_cutoff = server_time - timedelta(days=INITIAL_SYNC_LOOKBACK_DAYS)
    if since_utc is not None:
        sub_article_window = and_(
            UserSubscription.id.is_not(None),
            UserSubscription.is_enabled.is_(True),
            or_(
                Article.updated_at >= since_utc,
                and_(
                    UserSubscription.updated_at >= since_utc,
                    Article.updated_at >= lookback_cutoff,
                ),
            ),
        )
        bookmark_article_window = and_(
            UserArticleState.is_bookmarked.is_(True),
            or_(
                Article.updated_at >= since_utc,
                UserArticleState.updated_at >= since_utc,
            ),
        )
    else:
        sub_article_window = and_(
            UserSubscription.id.is_not(None),
            UserSubscription.is_enabled.is_(True),
            Article.updated_at >= lookback_cutoff,
        )
        bookmark_article_window = UserArticleState.is_bookmarked.is_(True)

    art_stmt = (
        select(Article, ArticleSummary, RssSource, UserSubscription)
        .join(ArticleSummary, ArticleSummary.article_id == Article.id)
        .join(RssSource, RssSource.id == Article.source_id)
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
            Article.summary_status == "completed",
            ArticleSummary.is_substantive.is_(True),
            or_(sub_article_window, bookmark_article_window),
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

    # 3. User article states changed since `since` (omit on cursor continuation pages)
    state_rows: list[UserArticleState] = []
    if cursor is None:
        state_stmt = select(UserArticleState).where(UserArticleState.user_id == current_user.id)
        if since_utc is not None:
            state_stmt = state_stmt.where(UserArticleState.updated_at >= since_utc)
        state_rows = list((await db.execute(state_stmt)).scalars().all())

    # 4. Lightweight processing telemetry (omit on cursor continuation pages)
    queued_feeds = 0
    pending_articles = 0
    active_processing_articles = 0
    if cursor is None:
        if since_utc is None:
            active_source_ids = [
                sub.source_id for sub, _ in sub_rows if sub.deleted_at is None and sub.is_enabled
            ]
        else:
            active_source_ids = list(
                (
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
            )
        queued_feeds = coordinator.active_count_for(active_source_ids)
        if active_source_ids:
            stale_cutoff = server_time - timedelta(minutes=STALE_PROCESSING_MINUTES)
            is_active_proc = and_(
                Article.summary_status == "processing",
                Article.updated_at > stale_cutoff,
            )
            counts_row = (
                await db.execute(
                    select(
                        func.count(Article.id).label("pending_total"),
                        func.coalesce(
                            func.sum(case((is_active_proc, 1), else_=0)), 0
                        ).label("active_proc"),
                    ).where(
                        Article.source_id.in_(active_source_ids),
                        or_(
                            and_(
                                Article.summary_status == "pending",
                                or_(
                                    Article.next_retry_at.is_(None),
                                    Article.next_retry_at <= server_time,
                                ),
                            ),
                            is_active_proc,
                        ),
                    )
                )
            ).one()
            pending_articles = int(counts_row.pending_total or 0)
            active_processing_articles = int(counts_row.active_proc or 0)

    is_processing = queued_feeds > 0 or active_processing_articles > 0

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
                icon_url=resolve_feed_icon_url(src.icon_url, src.site_url, src.canonical_url),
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
                source_name=(sub.custom_name if sub else None) or src.title,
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
        processing=SyncProcessingStatus(
            is_processing=is_processing,
            pending_feeds=queued_feeds,
            pending_articles=pending_articles,
        ),
    )


@router.post("/refresh", response_model=RefreshSyncResponse)
async def trigger_user_feed_refresh(
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> RefreshSyncResponse:
    """Enqueue any unpolled, stale, or pending feeds for the current user (cooldown-guarded)."""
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
    if not active_source_ids:
        return RefreshSyncResponse(queued_feeds=0, is_processing=False)

    allowed, _ = refresh_rate_limiter.check(current_user.id)
    if not allowed:
        return RefreshSyncResponse(
            queued_feeds=0,
            is_processing=coordinator.is_active_for(active_source_ids),
            rate_limited=True,
        )

    sources_to_queue = await identify_sources_needing_work(db, active_source_ids)
    await db.commit()
    queued = coordinator.enqueue_sources(sources_to_queue)
    return RefreshSyncResponse(
        queued_feeds=queued,
        is_processing=coordinator.is_active_for(active_source_ids),
        rate_limited=False,
    )

import base64
import json
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.auth import AuthenticatedUser, get_current_user
from app.core.errors import AppError
from app.db.models import (
    Article,
    ArticleSummary,
    RssSource,
    UserArticleState,
    UserSubscription,
)
from app.db.session import get_db

router = APIRouter(prefix="/api/v1/articles", tags=["Articles"])


class ArticleItemResponse(BaseModel):
    id: str
    source_id: str
    source_name: str
    title: str
    canonical_url: str
    author: str | None
    published_at: datetime
    image_url: str | None
    category: str | None
    bullet_summary: list[str]
    significance: str
    is_read: bool
    is_bookmarked: bool
    updated_at: datetime


class ArticleDetailResponse(ArticleItemResponse):
    raw_excerpt: str | None
    feed_tags: list[str]


class ArticlePageResponse(BaseModel):
    items: list[ArticleItemResponse]
    has_more: bool
    next_cursor: str | None


def encode_cursor(ts: datetime, item_id: str) -> str:
    raw = json.dumps({"ts": ts.isoformat(), "id": item_id}).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii")).decode("utf-8")
        data = json.loads(raw)
        ts = datetime.fromisoformat(data["ts"])
        item_id = str(UUID(str(data["id"])))
        return ts, item_id
    except Exception as exc:
        raise AppError(
            status_code=400,
            code="INVALID_CURSOR",
            message="Pagination cursor is malformed.",
        ) from exc


@router.get("", response_model=ArticlePageResponse)
async def list_articles(
    topic_id: str | None = Query(default=None),
    source_id: UUID | None = Query(default=None),
    unread_only: bool = Query(default=False),
    bookmarked_only: bool = Query(default=False),
    q: str | None = Query(default=None, max_length=120),
    cursor: str | None = Query(default=None),
    limit: int = Query(default=25, ge=1, le=50),
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ArticlePageResponse:
    stmt = (
        select(Article, ArticleSummary, RssSource, UserSubscription, UserArticleState)
        .join(ArticleSummary, ArticleSummary.article_id == Article.id)
        .join(RssSource, RssSource.id == Article.source_id)
    )
    if bookmarked_only:
        stmt = stmt.outerjoin(
            UserSubscription,
            and_(
                UserSubscription.source_id == Article.source_id,
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
            ),
        )
    else:
        stmt = stmt.join(
            UserSubscription,
            and_(
                UserSubscription.source_id == Article.source_id,
                UserSubscription.user_id == current_user.id,
                UserSubscription.deleted_at.is_(None),
                UserSubscription.is_enabled.is_(True),
            ),
        )

    stmt = stmt.outerjoin(
        UserArticleState,
        and_(
            UserArticleState.article_id == Article.id,
            UserArticleState.user_id == current_user.id,
        ),
    ).where(
        Article.summary_status == "completed",
        ArticleSummary.is_substantive.is_(True),
    )

    if topic_id:
        stmt = stmt.where(ArticleSummary.category_topic_id == topic_id)
    if source_id:
        stmt = stmt.where(Article.source_id == str(source_id))
    if unread_only:
        stmt = stmt.where(
            or_(UserArticleState.is_read.is_(None), UserArticleState.is_read.is_(False))
        )
    if bookmarked_only:
        stmt = stmt.where(UserArticleState.is_bookmarked.is_(True))
    if q and q.strip():
        escaped_q = q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{escaped_q}%"
        stmt = stmt.where(
            Article.title.ilike(pattern, escape="\\")
            | ArticleSummary.significance.ilike(pattern, escape="\\")
        )

    if cursor:
        c_ts, c_id = decode_cursor(cursor)
        stmt = stmt.where(
            or_(
                Article.published_at < c_ts,
                and_(Article.published_at == c_ts, Article.id < c_id),
            )
        )

    stmt = stmt.order_by(Article.published_at.desc(), Article.id.desc()).limit(limit + 1)
    rows = list((await db.execute(stmt)).all())

    has_more = len(rows) > limit
    page_rows = rows[:limit]
    next_cursor: str | None = None
    if has_more and page_rows:
        last_article = page_rows[-1][0]
        next_cursor = encode_cursor(last_article.published_at, str(last_article.id))

    items = [
        ArticleItemResponse(
            id=str(art.id),
            source_id=str(art.source_id),
            source_name=(sub.custom_name if sub else None) or src.title,
            title=art.title,
            canonical_url=art.canonical_url,
            author=art.author,
            published_at=art.published_at,
            image_url=art.image_url,
            category=summary.category_topic_id,
            bullet_summary=list(summary.bullet_summary),
            significance=summary.significance,
            is_read=bool(state.is_read) if state else False,
            is_bookmarked=bool(state.is_bookmarked) if state else False,
            updated_at=art.updated_at,
        )
        for art, summary, src, sub, state in page_rows
    ]
    return ArticlePageResponse(items=items, has_more=has_more, next_cursor=next_cursor)


@router.get("/{article_id}", response_model=ArticleDetailResponse)
async def get_article_detail(
    article_id: UUID,
    current_user: AuthenticatedUser = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> ArticleDetailResponse:
    row = (
        await db.execute(
            select(Article, ArticleSummary, RssSource, UserSubscription, UserArticleState)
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
                Article.id == str(article_id),
                Article.summary_status == "completed",
                or_(
                    UserSubscription.id.is_not(None),
                    UserArticleState.is_bookmarked.is_(True),
                ),
            )
        )
    ).one_or_none()

    if row is None:
        raise AppError(status_code=404, code="NOT_FOUND", message="Article not found.")

    art, summary, src, sub, state = row
    return ArticleDetailResponse(
        id=str(art.id),
        source_id=str(art.source_id),
        source_name=(sub.custom_name if sub else None) or src.title,
        title=art.title,
        canonical_url=art.canonical_url,
        author=art.author,
        published_at=art.published_at,
        image_url=art.image_url,
        category=summary.category_topic_id,
        bullet_summary=list(summary.bullet_summary),
        significance=summary.significance,
        is_read=bool(state.is_read) if state else False,
        is_bookmarked=bool(state.is_bookmarked) if state else False,
        updated_at=art.updated_at,
        raw_excerpt=art.raw_excerpt,
        feed_tags=list(art.feed_tags or []),
    )

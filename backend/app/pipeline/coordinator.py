import asyncio
import logging
from collections.abc import Iterable
from datetime import timedelta

import httpx
from openai import AsyncOpenAI
from sqlalchemy import case, delete, exists, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.rate_limit import SlidingWindowRateLimiter
from app.core.url_safety import build_safe_http_client
from app.db.base import utc_now
from app.db.models import Article, RssSource, UserArticleState
from app.db.session import AsyncSessionLocal
from app.pipeline.runner import poll_single_source
from app.pipeline.summarizer import (
    MAX_RETRIES,
    STALE_PROCESSING_MINUTES,
    run_ai_summarization_batch,
)

logger = logging.getLogger(__name__)

FRESHNESS_WINDOW_MINUTES = 30
PAUSED_RETRY_COOLDOWN_HOURS = 24
ON_DEMAND_MAX_SUMMARIES_PER_FEED = 5
ON_DEMAND_SOURCE_COOLDOWN_MAX_RUNS = 2
ON_DEMAND_SOURCE_COOLDOWN_SECONDS = 600.0


async def adjust_subscriber_count(
    db: AsyncSession,
    source_id: str,
    delta: int,
) -> int:
    """Atomically adjust RssSource.subscriber_count (clamped >= 0) and return the new count."""
    if delta >= 0:
        new_expr = RssSource.subscriber_count + delta
    else:
        new_expr = case(
            (RssSource.subscriber_count + delta < 0, 0),
            else_=RssSource.subscriber_count + delta,
        )
    new_count = (
        await db.execute(
            update(RssSource)
            .where(RssSource.id == source_id)
            .values(subscriber_count=new_expr, updated_at=utc_now())
            .returning(RssSource.subscriber_count)
            .execution_options(synchronize_session=False)
        )
    ).scalar_one_or_none()
    return int(new_count or 0)


async def cleanup_orphaned_source_articles(
    db: AsyncSession,
    source: RssSource,
    *,
    known_subscriber_count: int | None = None,
) -> int:
    """Delete unbookmarked articles for an unused source and reset its poll cache."""
    effective_count = (
        source.subscriber_count if known_subscriber_count is None else known_subscriber_count
    )
    if effective_count > 0:
        return 0

    bookmarked_exists = exists(
        select(UserArticleState.article_id).where(
            UserArticleState.article_id == Article.id,
            UserArticleState.is_bookmarked.is_(True),
        )
    )
    res = await db.execute(
        delete(Article).where(
            Article.source_id == source.id,
            ~bookmarked_exists,
        )
    )
    deleted = int(res.rowcount or 0)

    # Clear conditional GET & poll timestamps so future subscribers get a fresh fetch (not 304)
    now = utc_now()
    source.etag = None
    source.last_modified = None
    source.last_polled_at = None
    source.next_poll_at = now
    source.updated_at = now
    return deleted


async def identify_sources_needing_work(
    db: AsyncSession,
    source_ids: Iterable[str],
    *,
    freshness_minutes: int = FRESHNESS_WINDOW_MINUTES,
) -> list[str]:
    """Return subset of source_ids that need fetching or AI summarization."""
    unique_ids = list(dict.fromkeys(str(sid) for sid in source_ids if sid))
    if not unique_ids:
        return []

    # Flush pending session updates (e.g. subscriber_count increments) before querying
    await db.flush()

    now = utc_now()
    fresh_cutoff = now - timedelta(minutes=freshness_minutes)
    paused_cutoff = now - timedelta(hours=PAUSED_RETRY_COOLDOWN_HOURS)
    stale_proc_cutoff = now - timedelta(minutes=STALE_PROCESSING_MINUTES)

    sources = list(
        (
            await db.execute(
                select(RssSource).where(
                    RssSource.id.in_(unique_ids),
                    RssSource.subscriber_count > 0,
                    RssSource.status != "invalid",
                )
            )
        )
        .scalars()
        .all()
    )
    if not sources:
        return []

    valid_ids = [str(s.id) for s in sources]
    pending_source_ids = set(
        (
            await db.execute(
                select(Article.source_id)
                .where(
                    Article.source_id.in_(valid_ids),
                    or_(
                        (Article.summary_status == "pending")
                        & or_(Article.next_retry_at.is_(None), Article.next_retry_at <= now),
                        (Article.summary_status == "failed")
                        & (Article.retry_count < MAX_RETRIES)
                        & (Article.next_retry_at <= now),
                        (Article.summary_status == "processing")
                        & (Article.updated_at <= stale_proc_cutoff),
                    ),
                )
                .distinct()
            )
        )
        .scalars()
        .all()
    )

    needing_work: list[str] = []
    source_by_id = {str(s.id): s for s in sources}
    for sid in unique_ids:
        src = source_by_id.get(sid)
        if src is None:
            continue

        if src.status == "paused":
            can_retry_paused = src.last_polled_at is None or src.last_polled_at <= paused_cutoff
            needs_poll = can_retry_paused
        else:
            needs_poll = (
                src.last_polled_at is None
                or src.last_polled_at <= fresh_cutoff
                or src.next_poll_at <= now
            )
        has_pending = sid in pending_source_ids

        if needs_poll:
            if src.status == "paused":
                src.status = "active"
                src.consecutive_failures = 0
                src.last_error = None
            src.next_poll_at = now
            src.updated_at = now

        if needs_poll or has_pending:
            needing_work.append(sid)

    return needing_work


class FeedPipelineCoordinator:
    """In-process deduplicated priority queue for feed-by-feed on-demand ingestion."""

    def __init__(
        self,
        *,
        session_factory: async_sessionmaker[AsyncSession] | None = None,
        auto_start: bool = True,
    ) -> None:
        self._session_factory = session_factory or AsyncSessionLocal
        self._auto_start = auto_start
        self._queue: asyncio.Queue[str] = asyncio.Queue()
        self._queued_or_active: set[str] = set()
        self._worker_task: asyncio.Task[None] | None = None
        self._source_cooldown = SlidingWindowRateLimiter(
            max_requests=ON_DEMAND_SOURCE_COOLDOWN_MAX_RUNS,
            window_seconds=ON_DEMAND_SOURCE_COOLDOWN_SECONDS,
        )

    def reset(
        self,
        *,
        auto_start: bool = True,
        session_factory: async_sessionmaker[AsyncSession] | None = None,
    ) -> None:
        """Reset queue state (primarily for tests)."""
        if self._worker_task and not self._worker_task.done():
            self._worker_task.cancel()
        self._worker_task = None
        self._queue = asyncio.Queue()
        self._queued_or_active.clear()
        self._source_cooldown.clear()
        self._auto_start = auto_start
        if session_factory is not None:
            self._session_factory = session_factory
        else:
            self._session_factory = AsyncSessionLocal

    def is_active_for(self, source_ids: Iterable[str]) -> bool:
        return any(str(sid) in self._queued_or_active for sid in source_ids)

    def active_count_for(self, source_ids: Iterable[str]) -> int:
        return sum(1 for sid in set(str(s) for s in source_ids) if sid in self._queued_or_active)

    def enqueue_sources(self, source_ids: Iterable[str]) -> int:
        """Enqueue deduplicated source IDs and ensure the background worker is running."""
        added = 0
        for raw_id in source_ids:
            sid = str(raw_id)
            if not sid or sid in self._queued_or_active:
                continue
            allowed, _ = self._source_cooldown.check(sid)
            if not allowed:
                logger.info("Skipping on-demand enqueue for source=%s: cooldown active", sid)
                continue
            self._queued_or_active.add(sid)
            self._queue.put_nowait(sid)
            added += 1

        if added > 0 and self._auto_start:
            self._ensure_worker_started()
        return added

    def _ensure_worker_started(self) -> None:
        if self._worker_task is not None and not self._worker_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._worker_task = loop.create_task(self._drain_loop(), name="feed-pipeline-coordinator")

    async def process_one_source(
        self,
        source_id: str,
        *,
        http_client: httpx.AsyncClient | None = None,
        ai_client: AsyncOpenAI | None = None,
        max_summaries: int = ON_DEMAND_MAX_SUMMARIES_PER_FEED,
        pacing_seconds: float = 0.5,
    ) -> str:
        """Poll (if stale/unpolled) and summarize newest pending articles for one feed."""
        async with self._session_factory() as session:
            source = (
                await session.execute(select(RssSource).where(RssSource.id == source_id))
            ).scalar_one_or_none()
            if source is None or source.subscriber_count <= 0 or source.status == "invalid":
                return "skipped"

            now = utc_now()
            fresh_cutoff = now - timedelta(minutes=FRESHNESS_WINDOW_MINUTES)
            needs_poll = source.status != "paused" and (
                source.last_polled_at is None
                or source.last_polled_at <= fresh_cutoff
                or source.next_poll_at <= now
            )

            if needs_poll:
                poll_res = await poll_single_source(
                    session, source_id, http_client=http_client
                )
                logger.info(
                    "On-demand poll source=%s status=%s inserted=%d",
                    source_id,
                    poll_res.status,
                    poll_res.articles_inserted,
                )

            ai_res = await run_ai_summarization_batch(
                session,
                ai_client=ai_client,
                max_summaries=max_summaries,
                pacing_seconds=pacing_seconds,
                source_ids=[source_id],
            )
            logger.info(
                "On-demand summarize source=%s status=%s generated=%d reused=%d failed=%d",
                source_id,
                ai_res.status,
                ai_res.summaries_generated,
                ai_res.summaries_reused,
                ai_res.summaries_failed,
            )
            return ai_res.status

    async def _drain_loop(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
        ai_client: AsyncOpenAI | None = None,
        pacing_seconds: float = 0.5,
    ) -> None:
        owns_http = http_client is None
        client = http_client or build_safe_http_client(
            timeout_seconds=15.0,
            limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        )
        cancelled = False
        try:
            while not self._queue.empty():
                source_id = self._queue.get_nowait()
                abort_queue = False
                try:
                    ai_status = await self.process_one_source(
                        source_id,
                        http_client=client,
                        ai_client=ai_client,
                        pacing_seconds=pacing_seconds,
                    )
                    if ai_status == "budget_exhausted":
                        logger.info("Stopping on-demand drain: daily AI budget exhausted")
                        abort_queue = True
                except asyncio.CancelledError:
                    cancelled = True
                    raise
                except Exception:
                    logger.exception("On-demand processing failed for source=%s", source_id)
                finally:
                    self._queued_or_active.discard(source_id)
                    self._queue.task_done()

                if abort_queue:
                    while not self._queue.empty():
                        dropped = self._queue.get_nowait()
                        self._queued_or_active.discard(dropped)
                        self._queue.task_done()
                    break
        finally:
            if owns_http:
                await client.aclose()
            if self._worker_task is asyncio.current_task():
                self._worker_task = None
            if not cancelled and not self._queue.empty() and self._auto_start:
                self._ensure_worker_started()

    async def drain_now(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
        ai_client: AsyncOpenAI | None = None,
        pacing_seconds: float = 0.0,
    ) -> None:
        """Deterministically drain all queued sources in-line (for tests/manual runs)."""
        await self._drain_loop(
            http_client=http_client,
            ai_client=ai_client,
            pacing_seconds=pacing_seconds,
        )

    async def shutdown(self) -> None:
        """Gracefully cancel any in-flight background drain task on app shutdown."""
        if self._worker_task is not None and not self._worker_task.done():
            self._worker_task.cancel()
            try:
                await self._worker_task
            except asyncio.CancelledError:
                pass
        self._worker_task = None
        self._queued_or_active.clear()


coordinator = FeedPipelineCoordinator()

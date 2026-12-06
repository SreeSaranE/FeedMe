import asyncio
import logging
import weakref
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from uuid import uuid4

import httpx
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.url_safety import build_safe_http_client
from app.db.base import utc_now
from app.db.models import Article, ProcessingJob, RssSource
from app.pipeline.deduplicator import (
    compute_content_hash,
    find_existing_duplicates,
    normalize_article_identity,
)
from app.pipeline.extractor import extract_article_text, truncate_excerpt
from app.pipeline.fetcher import FeedFetchOutcome, fetch_feed
from app.pipeline.parser import ParsedFeedEntry, parse_feed_entries

logger = logging.getLogger(__name__)

_IN_PROCESS_LOCK = asyncio.Lock()
_SOURCE_LOCKS: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()


def _get_source_lock(source_id: str) -> asyncio.Lock:
    lock = _SOURCE_LOCKS.get(source_id)
    if lock is None:
        lock = asyncio.Lock()
        _SOURCE_LOCKS[source_id] = lock
    return lock

MAX_CONCURRENT_FEED_FETCHES = 4
MAX_CONCURRENT_EXTRACTIONS = 3
MIN_POLL_INTERVAL_MINUTES = 30
MAX_IDLE_POLL_INTERVAL_MINUTES = 360
DEGRADED_FAILURE_THRESHOLD = 5
PAUSED_FAILURE_THRESHOLD = 15

_FAILURE_BACKOFF_MINUTES = (30, 120, 360, 1440)


@dataclass(frozen=True, slots=True)
class PipelineRunResult:
    status: str  # "completed", "partial", "failed", "skipped"
    feeds_processed: int = 0
    articles_inserted: int = 0
    reason: str | None = None
    job_id: str | None = None


@dataclass(frozen=True, slots=True)
class SingleFeedPollResult:
    source_id: str
    status: str  # "ok", "not_modified", "error"
    articles_inserted: int = 0
    error: str | None = None


def is_pipeline_running() -> bool:
    """Return True if an in-process pipeline batch is currently active."""
    return _IN_PROCESS_LOCK.locked()


def _next_idle_interval(current_minutes: int) -> int:
    """Gradually back off idle/304 feeds: 60 -> 120 -> 240 -> 360 min."""
    if current_minutes < 60:
        return 60
    return min(MAX_IDLE_POLL_INTERVAL_MINUTES, current_minutes * 2)


def _next_active_interval(current_minutes: int) -> int:
    """Speed up feeds that produced new articles toward the 30-60 min floor."""
    if current_minutes <= 60:
        return max(MIN_POLL_INTERVAL_MINUTES, current_minutes)
    return max(60, current_minutes // 2)


def _failure_backoff_minutes(consecutive_failures: int) -> int:
    idx = min(max(0, consecutive_failures - 1), len(_FAILURE_BACKOFF_MINUTES) - 1)
    return _FAILURE_BACKOFF_MINUTES[idx]


@dataclass(slots=True)
class _FetchedFeedPayload:
    source: RssSource
    outcome: FeedFetchOutcome
    entries: list[ParsedFeedEntry]


async def _fetch_and_parse_one(
    source: RssSource,
    semaphore: asyncio.Semaphore,
    client: httpx.AsyncClient,
) -> _FetchedFeedPayload:
    async with semaphore:
        outcome = await fetch_feed(
            source.canonical_url,
            etag=source.etag,
            last_modified=source.last_modified,
            client=client,
        )
        entries: list[ParsedFeedEntry] = []
        if outcome.status == "ok" and outcome.body:
            entries = await parse_feed_entries(outcome.body, outcome.final_url)
        return _FetchedFeedPayload(source=source, outcome=outcome, entries=entries)


async def _extract_with_limit(
    url: str,
    summary_text: str,
    client: httpx.AsyncClient,
    semaphore: asyncio.Semaphore,
) -> str:
    async with semaphore:
        return await extract_article_text(url, summary_text, client=client)


async def _insert_article_ignore_conflict(
    db: AsyncSession,
    values: dict[str, Any],
) -> bool:
    """Insert an Article ignoring unique conflicts on url_hash or (source_id, external_guid)."""
    bind = db.get_bind()
    dialect_name = bind.dialect.name if bind is not None else ""
    if dialect_name == "postgresql":
        stmt = pg_insert(Article).values(**values).on_conflict_do_nothing()
    elif dialect_name == "sqlite":
        stmt = sqlite_insert(Article).values(**values).on_conflict_do_nothing()
    else:
        db.add(Article(**values))
        return True
    res = await db.execute(stmt)
    return int(res.rowcount or 0) > 0


async def _persist_fetched_payload(
    db: AsyncSession,
    payload: _FetchedFeedPayload,
    *,
    client: httpx.AsyncClient,
) -> SingleFeedPollResult:
    """Persist one fetched feed's new articles and update source polling state."""
    source = payload.source
    outcome = payload.outcome
    poll_time = utc_now()
    source.last_polled_at = poll_time
    source.updated_at = poll_time

    if outcome.status in ("transient_error", "permanent_error"):
        source.consecutive_failures += 1
        source.last_error = (outcome.error or "Unknown fetch error")[:500]

        if (
            outcome.status == "permanent_error"
            or source.consecutive_failures >= PAUSED_FAILURE_THRESHOLD
        ):
            source.status = "paused"
            backoff = 1440
        elif source.consecutive_failures >= DEGRADED_FAILURE_THRESHOLD:
            source.status = "degraded"
            backoff = _failure_backoff_minutes(source.consecutive_failures)
        else:
            backoff = _failure_backoff_minutes(source.consecutive_failures)

        source.next_poll_at = poll_time + timedelta(minutes=backoff)
        return SingleFeedPollResult(
            source_id=str(source.id),
            status="error",
            articles_inserted=0,
            error=f"{source.title}: {source.last_error}",
        )

    # Successful fetch (200 or 304)
    source.consecutive_failures = 0
    source.last_error = None
    source.status = "active"
    if outcome.etag:
        source.etag = outcome.etag
    if outcome.last_modified:
        source.last_modified = outcome.last_modified

    if outcome.status == "not_modified" or not payload.entries:
        source.poll_interval_minutes = _next_idle_interval(source.poll_interval_minutes)
        source.next_poll_at = poll_time + timedelta(minutes=source.poll_interval_minutes)
        return SingleFeedPollResult(
            source_id=str(source.id),
            status="not_modified",
            articles_inserted=0,
        )

    # Multi-layer deduplication
    identities = [normalize_article_identity(e.url) for e in payload.entries]
    url_hashes = [h for _, h in identities]
    guids = [e.external_guid for e in payload.entries if e.external_guid]

    existing_hashes, existing_guids = await find_existing_duplicates(
        db,
        source_id=source.id,
        url_hashes=url_hashes,
        external_guids=guids,
    )

    seen_batch_hashes: set[str] = set()
    seen_batch_guids: set[str] = set()
    candidates: list[tuple[ParsedFeedEntry, str, str]] = []

    for entry, (canon_url, u_hash) in zip(payload.entries, identities, strict=True):
        if u_hash in existing_hashes or u_hash in seen_batch_hashes:
            continue
        if entry.external_guid and (
            entry.external_guid in existing_guids or entry.external_guid in seen_batch_guids
        ):
            continue

        seen_batch_hashes.add(u_hash)
        if entry.external_guid:
            seen_batch_guids.add(entry.external_guid)
        candidates.append((entry, canon_url, u_hash))

    # Bounded concurrent HTML extraction for short RSS excerpts
    extract_sem = asyncio.Semaphore(MAX_CONCURRENT_EXTRACTIONS)
    enriched_texts = await asyncio.gather(
        *(
            _extract_with_limit(canon_url, entry.summary_text, client, extract_sem)
            for entry, canon_url, _ in candidates
        )
    )

    new_for_source = 0
    for (entry, canon_url, u_hash), enriched_text in zip(candidates, enriched_texts, strict=True):
        content_hash = compute_content_hash(entry.title, enriched_text)
        inserted = await _insert_article_ignore_conflict(
            db,
            {
                "id": str(uuid4()),
                "source_id": source.id,
                "external_guid": entry.external_guid,
                "canonical_url": canon_url,
                "url_hash": u_hash,
                "content_hash": content_hash,
                "title": entry.title,
                "author": entry.author,
                "published_at": entry.published_at,
                "image_url": entry.image_url,
                "raw_excerpt": truncate_excerpt(enriched_text),
                "feed_tags": entry.feed_tags,
                "summary_status": "pending",
                "retry_count": 0,
                "fetched_at": poll_time,
                "updated_at": poll_time,
            },
        )
        if inserted:
            new_for_source += 1

    if new_for_source > 0:
        source.last_new_article_at = poll_time
        source.poll_interval_minutes = _next_active_interval(source.poll_interval_minutes)
    else:
        source.poll_interval_minutes = _next_idle_interval(source.poll_interval_minutes)
    source.next_poll_at = poll_time + timedelta(minutes=source.poll_interval_minutes)

    return SingleFeedPollResult(
        source_id=str(source.id),
        status="ok",
        articles_inserted=new_for_source,
    )


async def poll_single_source(
    db: AsyncSession,
    source_id: str,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> SingleFeedPollResult:
    """Fetch, parse, deduplicate, and commit one RSS source immediately."""
    async with _get_source_lock(str(source_id)):
        source = (
            await db.execute(select(RssSource).where(RssSource.id == source_id))
        ).scalar_one_or_none()
        if source is None:
            return SingleFeedPollResult(
                source_id=source_id, status="error", error="Source not found"
            )

        owns_client = http_client is None
        client = http_client or build_safe_http_client(
            timeout_seconds=15.0,
            limits=httpx.Limits(max_connections=10, max_keepalive_connections=5),
        )
        try:
            sem = asyncio.Semaphore(1)
            payload = await _fetch_and_parse_one(source, sem, client)
            result = await _persist_fetched_payload(db, payload, client=client)
            await db.commit()
            return result
        except Exception:
            await db.rollback()
            raise
        finally:
            if owns_client:
                await client.aclose()


async def run_feed_poll_batch(
    db: AsyncSession,
    *,
    max_feeds: int | None = None,
    http_client: httpx.AsyncClient | None = None,
) -> PipelineRunResult:
    """Poll a bounded batch of due RSS feeds with per-feed commits and telemetry."""
    if _IN_PROCESS_LOCK.locked():
        return PipelineRunResult(status="skipped", reason="already_running")

    async with _IN_PROCESS_LOCK:
        settings = get_settings()
        batch_limit = max_feeds if max_feeds is not None else settings.max_feeds_per_run
        now = utc_now()

        job = ProcessingJob(
            job_type="feed_poll_batch",
            status="running",
            started_at=now,
        )
        db.add(job)
        await db.commit()
        job_id = str(job.id)

        feeds_processed = 0
        articles_inserted = 0
        errors: list[str] = []

        try:
            due_sources = list(
                (
                    await db.execute(
                        select(RssSource)
                        .where(
                            RssSource.status.in_(("active", "degraded")),
                            RssSource.subscriber_count > 0,
                            RssSource.next_poll_at <= now,
                        )
                        .order_by(RssSource.next_poll_at.asc())
                        .limit(batch_limit)
                    )
                )
                .scalars()
                .all()
            )

            owns_client = http_client is None
            client = http_client or build_safe_http_client(
                timeout_seconds=15.0,
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            )
            try:
                semaphore = asyncio.Semaphore(MAX_CONCURRENT_FEED_FETCHES)
                payloads = await asyncio.gather(
                    *(_fetch_and_parse_one(src, semaphore, client) for src in due_sources)
                )

                for payload in payloads:
                    src_id = str(payload.source.id)
                    src_title = payload.source.title
                    async with _get_source_lock(src_id):
                        try:
                            async with db.begin_nested():
                                res = await _persist_fetched_payload(db, payload, client=client)
                            feeds_processed += 1
                            articles_inserted += res.articles_inserted
                            if res.error:
                                errors.append(res.error)
                            # Commit per feed so inserted articles are immediately visible
                            await db.commit()
                        except Exception as feed_exc:
                            logger.exception(
                                "Failed persisting feed source=%s: %s",
                                src_id,
                                feed_exc,
                            )
                            feeds_processed += 1
                            errors.append(f"{src_title}: {type(feed_exc).__name__}")
            finally:
                if owns_client:
                    await client.aclose()

            if errors and feeds_processed == len(errors):
                final_status = "failed"
            elif errors:
                final_status = "partial"
            else:
                final_status = "completed"
            error_summary = "; ".join(errors)[:2000] if errors else None

            await db.execute(
                update(ProcessingJob)
                .where(ProcessingJob.id == job_id)
                .values(
                    status=final_status,
                    feeds_processed=feeds_processed,
                    articles_inserted=articles_inserted,
                    error_summary=error_summary,
                    finished_at=utc_now(),
                )
            )
            await db.commit()
            return PipelineRunResult(
                status=final_status,
                feeds_processed=feeds_processed,
                articles_inserted=articles_inserted,
                job_id=job_id,
            )
        except asyncio.CancelledError:
            logger.warning("Feed poll batch cancelled during shutdown")
            try:
                await asyncio.shield(db.rollback())
                cancel_status = "partial" if feeds_processed > 0 else "failed"
                await asyncio.shield(
                    db.execute(
                        update(ProcessingJob)
                        .where(ProcessingJob.id == job_id)
                        .values(
                            status=cancel_status,
                            feeds_processed=feeds_processed,
                            articles_inserted=articles_inserted,
                            error_summary="Cancelled during shutdown",
                            finished_at=utc_now(),
                        )
                        .execution_options(synchronize_session=False)
                    )
                )
                await asyncio.shield(db.commit())
            except Exception:
                await db.rollback()
            raise
        except Exception as exc:
            logger.exception("Feed poll batch crashed: %s", exc)
            await db.rollback()
            try:
                await db.execute(
                    update(ProcessingJob)
                    .where(ProcessingJob.id == job_id)
                    .values(
                        status="failed",
                        feeds_processed=feeds_processed,
                        articles_inserted=articles_inserted,
                        error_summary=f"{type(exc).__name__}: {exc}"[:2000],
                        finished_at=utc_now(),
                    )
                    .execution_options(synchronize_session=False)
                )
                await db.commit()
            except Exception:
                await db.rollback()
            raise

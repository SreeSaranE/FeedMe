import asyncio
import hmac
import logging

from fastapi import APIRouter, BackgroundTasks, Depends, Header, Query, Request
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.errors import AppError
from app.core.rate_limit import SlidingWindowRateLimiter, get_client_ip
from app.db.session import AsyncSessionLocal, get_db
from app.pipeline.retention import run_retention_cleanup
from app.pipeline.runner import is_pipeline_running, run_feed_poll_batch
from app.pipeline.summarizer import run_ai_summarization_batch

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/internal/jobs", include_in_schema=False)

# Covers the entire poll + AI summarization lifecycle so overlapping cron triggers
# cannot start a second batch while summarization is still running.
_CRON_PIPELINE_LOCK = asyncio.Lock()
cron_ip_rate_limiter = SlidingWindowRateLimiter(max_requests=20, window_seconds=60.0)


def is_cron_pipeline_running() -> bool:
    return _CRON_PIPELINE_LOCK.locked() or is_pipeline_running()


def verify_cron_secret(
    request: Request,
    x_cron_secret: str | None = Header(default=None, alias="X-Cron-Secret"),
) -> None:
    """Validate internal cron header with per-IP throttling and constant-time comparison."""
    cron_ip_rate_limiter.enforce(get_client_ip(request))
    expected = get_settings().cron_secret
    if not x_cron_secret or not hmac.compare_digest(x_cron_secret, expected):
        raise AppError(
            status_code=403,
            code="FORBIDDEN",
            message="Invalid or missing cron secret.",
        )


async def _run_pipeline_in_background(*, summarize: bool = True) -> None:
    if _CRON_PIPELINE_LOCK.locked():
        return
    async with _CRON_PIPELINE_LOCK:
        async with AsyncSessionLocal() as session:
            try:
                poll_res = await run_feed_poll_batch(session)
                logger.info(
                    "Background feed poll finished: status=%s feeds=%d articles=%d",
                    poll_res.status,
                    poll_res.feeds_processed,
                    poll_res.articles_inserted,
                )
                if summarize and poll_res.status != "skipped":
                    ai_res = await run_ai_summarization_batch(session)
                    logger.info(
                        "Background AI summary finished: status=%s generated=%d "
                        "reused=%d failed=%d",
                        ai_res.status,
                        ai_res.summaries_generated,
                        ai_res.summaries_reused,
                        ai_res.summaries_failed,
                    )
            except Exception:
                logger.exception("Background pipeline run failed")


@router.post("/process-feeds", dependencies=[Depends(verify_cron_secret)])
async def trigger_process_feeds(
    background_tasks: BackgroundTasks,
    wait: bool = Query(default=False),
    summarize: bool | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    """Trigger a bounded RSS feed polling (+ optional AI summarization) batch."""
    if is_cron_pipeline_running():
        return JSONResponse(
            status_code=200,
            content={"status": "skipped", "reason": "already_running"},
        )

    should_summarize = (not wait) if summarize is None else summarize

    if wait:
        async with _CRON_PIPELINE_LOCK:
            poll_res = await run_feed_poll_batch(db)
            body: dict[str, object] = {
                "status": poll_res.status,
                "feeds_processed": poll_res.feeds_processed,
                "articles_inserted": poll_res.articles_inserted,
                "job_id": poll_res.job_id,
            }
            if poll_res.reason:
                body["reason"] = poll_res.reason
            failed = poll_res.status == "failed"
            if should_summarize and poll_res.status != "skipped":
                ai_res = await run_ai_summarization_batch(db)
                body["summarization"] = {
                    "status": ai_res.status,
                    "summaries_generated": ai_res.summaries_generated,
                    "summaries_reused": ai_res.summaries_reused,
                    "summaries_skipped": ai_res.summaries_skipped,
                    "summaries_failed": ai_res.summaries_failed,
                }
                if ai_res.status == "failed":
                    failed = True
            return JSONResponse(status_code=502 if failed else 200, content=body)

    background_tasks.add_task(_run_pipeline_in_background, summarize=should_summarize)
    return JSONResponse(status_code=202, content={"status": "accepted"})


@router.post("/cleanup", dependencies=[Depends(verify_cron_secret)])
async def trigger_retention_cleanup(
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    """Run weekly retention cleanup for old unbookmarked articles and job logs."""
    result = await run_retention_cleanup(db)
    return JSONResponse(
        status_code=200,
        content={
            "status": "completed",
            "articles_deleted": result.articles_deleted,
            "jobs_deleted": result.jobs_deleted,
            "job_id": result.job_id,
        },
    )

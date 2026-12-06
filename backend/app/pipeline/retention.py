from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import delete, exists, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.base import utc_now
from app.db.models import Article, ProcessingJob, RssSource, UserArticleState, UserSubscription

ARTICLE_RETENTION_DAYS = 45
JOB_LOG_RETENTION_DAYS = 14


@dataclass(frozen=True, slots=True)
class RetentionCleanupResult:
    articles_deleted: int
    jobs_deleted: int
    job_id: str


async def run_retention_cleanup(
    db: AsyncSession,
    *,
    article_retention_days: int = ARTICLE_RETENTION_DAYS,
    job_log_retention_days: int = JOB_LOG_RETENTION_DAYS,
) -> RetentionCleanupResult:
    """Prune old unbookmarked articles and expired processing job logs."""
    now = utc_now()
    article_cutoff = now - timedelta(days=article_retention_days)
    job_cutoff = now - timedelta(days=job_log_retention_days)

    job = ProcessingJob(
        job_type="retention_cleanup",
        status="running",
        started_at=now,
    )
    db.add(job)
    await db.flush()

    bookmarked_exists = exists(
        select(UserArticleState.article_id).where(
            UserArticleState.article_id == Article.id,
            UserArticleState.is_bookmarked.is_(True),
        )
    )

    art_result = await db.execute(
        delete(Article).where(
            Article.published_at < article_cutoff,
            ~bookmarked_exists,
        )
    )
    articles_deleted = int(art_result.rowcount or 0)

    job_result = await db.execute(
        delete(ProcessingJob).where(
            ProcessingJob.started_at < job_cutoff,
            ProcessingJob.id != job.id,
        )
    )
    jobs_deleted = int(job_result.rowcount or 0)

    # Reconcile any drifted RssSource.subscriber_count values against active subscriptions
    actual_counts = (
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
        .where(RssSource.subscriber_count != actual_counts)
        .values(subscriber_count=actual_counts, updated_at=now)
        .execution_options(synchronize_session=False)
    )

    job.status = "completed"
    job.finished_at = utc_now()
    await db.commit()

    return RetentionCleanupResult(
        articles_deleted=articles_deleted,
        jobs_deleted=jobs_deleted,
        job_id=str(job.id),
    )

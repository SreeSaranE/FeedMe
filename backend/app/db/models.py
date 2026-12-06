from datetime import datetime
from uuid import uuid4

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, JSONType, utc_now


def _new_uuid() -> str:
    return str(uuid4())


class UserProfile(Base):
    """Application profile mirroring Supabase auth.users(id)."""

    __tablename__ = "user_profiles"
    __table_args__ = (
        CheckConstraint(
            "retention_days >= 7 AND retention_days <= 90",
            name="ck_user_profiles_retention_days",
        ),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True)
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    display_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    avatar_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    onboarding_completed: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    auto_sync_on_start: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    retention_days: Mapped[int] = mapped_column(
        SmallInteger, nullable=False, default=30, server_default="30"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class Topic(Base):
    """Canonical curated topic catalog."""

    __tablename__ = "topics"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    label: Mapped[str] = mapped_column(String(100), nullable=False)
    icon: Mapped[str] = mapped_column(String(64), nullable=False)
    relevance_hint: Mapped[str] = mapped_column(Text, nullable=False)
    sort_order: Mapped[int] = mapped_column(SmallInteger, nullable=False, default=0)
    is_active: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )


class UserTopic(Base):
    """Many-to-many join between users and selected topics."""

    __tablename__ = "user_topics"

    user_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("user_profiles.id", ondelete="CASCADE"),
        primary_key=True,
    )
    topic_id: Mapped[str] = mapped_column(
        String(64),
        ForeignKey("topics.id", ondelete="CASCADE"),
        primary_key=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )


class RssSource(Base):
    """Global deduplicated registry of curated and user-added RSS/Atom feeds."""

    __tablename__ = "rss_sources"
    __table_args__ = (
        CheckConstraint(
            "poll_interval_minutes >= 30 AND poll_interval_minutes <= 1440",
            name="ck_rss_sources_poll_interval",
        ),
        CheckConstraint(
            "status IN ('active', 'degraded', 'paused', 'invalid')",
            name="ck_rss_sources_status",
        ),
        CheckConstraint(
            "subscriber_count >= 0",
            name="ck_rss_sources_subscriber_count",
        ),
        Index(
            "idx_rss_sources_due_poll",
            "next_poll_at",
            postgresql_where=text("status IN ('active', 'degraded') AND subscriber_count > 0"),
        ),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_new_uuid)
    canonical_url: Mapped[str] = mapped_column(Text, nullable=False)
    url_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    site_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    icon_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    default_topic_id: Mapped[str | None] = mapped_column(
        String(64), ForeignKey("topics.id", ondelete="SET NULL"), nullable=True
    )
    is_curated: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    is_default_for_topic: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    is_mixed_topic: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )

    # Conditional GET & adaptive polling
    etag: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_modified: Mapped[str | None] = mapped_column(Text, nullable=True)
    poll_interval_minutes: Mapped[int] = mapped_column(
        Integer, nullable=False, default=60, server_default="60"
    )
    last_polled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_new_article_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    next_poll_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )

    # Health & subscriber telemetry
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="active", server_default="active"
    )
    consecutive_failures: Mapped[int] = mapped_column(
        SmallInteger, nullable=False, default=0, server_default="0"
    )
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    subscriber_count: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )

    created_by_user_id: Mapped[str | None] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("user_profiles.id", ondelete="SET NULL"),
        nullable=True,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class UserSubscription(Base):
    """Per-user subscription to a canonical RssSource with soft-delete tombstones."""

    __tablename__ = "user_subscriptions"
    __table_args__ = (
        UniqueConstraint("user_id", "source_id", name="uq_user_subscriptions_user_source"),
        Index("idx_user_subscriptions_user_updated", "user_id", "updated_at"),
        Index(
            "idx_user_subscriptions_source_active",
            "source_id",
            postgresql_where=text("deleted_at IS NULL AND is_enabled = true"),
        ),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_new_uuid)
    user_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("user_profiles.id", ondelete="CASCADE"),
        nullable=False,
    )
    source_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("rss_sources.id", ondelete="CASCADE"),
        nullable=False,
    )
    custom_name: Mapped[str | None] = mapped_column(String(160), nullable=True)
    is_enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Article(Base):
    """Canonical globally deduplicated RSS article."""

    __tablename__ = "articles"
    __table_args__ = (
        CheckConstraint(
            "summary_status IN ('pending', 'processing', 'completed', 'skipped', 'failed')",
            name="ck_articles_summary_status",
        ),
        Index(
            "idx_articles_source_guid",
            "source_id",
            "external_guid",
            unique=True,
            postgresql_where=text("external_guid IS NOT NULL"),
        ),
        Index(
            "idx_articles_content_hash",
            "content_hash",
            postgresql_where=text("content_hash IS NOT NULL"),
        ),
        Index(
            "idx_articles_pending_summary",
            "next_retry_at",
            "published_at",
            postgresql_where=text("summary_status IN ('pending', 'failed')"),
        ),
        Index(
            "idx_articles_source_pending",
            "source_id",
            "published_at",
            postgresql_where=text("summary_status IN ('pending', 'processing', 'failed')"),
        ),
        Index(
            "idx_articles_sync_cursor",
            "source_id",
            "updated_at",
            "id",
            postgresql_where=text("summary_status = 'completed'"),
        ),
        Index(
            "idx_articles_completed_published",
            "source_id",
            "published_at",
            "id",
            postgresql_where=text("summary_status = 'completed'"),
        ),
        Index("idx_articles_published_at", "published_at"),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_new_uuid)
    source_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("rss_sources.id", ondelete="CASCADE"),
        nullable=False,
    )
    external_guid: Mapped[str | None] = mapped_column(Text, nullable=True)
    canonical_url: Mapped[str] = mapped_column(Text, nullable=False)
    url_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    content_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    author: Mapped[str | None] = mapped_column(String(200), nullable=True)
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    raw_excerpt: Mapped[str | None] = mapped_column(Text, nullable=True)
    feed_tags: Mapped[list[str]] = mapped_column(JSONType, nullable=False, default=list)

    summary_status: Mapped[str] = mapped_column(
        String(16), nullable=False, default="pending", server_default="pending"
    )
    retry_count: Mapped[int] = mapped_column(
        SmallInteger, nullable=False, default=0, server_default="0"
    )
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)

    fetched_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class ArticleSummary(Base):
    """Shared 1:1 AI digest for a summarized article."""

    __tablename__ = "article_summaries"
    __table_args__ = (
        Index("idx_article_summaries_created_at", "created_at"),
    )

    article_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("articles.id", ondelete="CASCADE"),
        primary_key=True,
    )
    category_topic_id: Mapped[str | None] = mapped_column(
        String(64), ForeignKey("topics.id", ondelete="SET NULL"), nullable=True
    )
    bullet_summary: Mapped[list[str]] = mapped_column(JSONType, nullable=False)
    significance: Mapped[str] = mapped_column(Text, nullable=False)
    is_substantive: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    model_used: Mapped[str] = mapped_column(String(120), nullable=False)
    prompt_version: Mapped[int] = mapped_column(
        SmallInteger, nullable=False, default=1, server_default="1"
    )
    input_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    output_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )


class UserArticleState(Base):
    """Sparse per-user read and bookmark state."""

    __tablename__ = "user_article_states"
    __table_args__ = (
        Index("idx_user_article_states_user_updated", "user_id", "updated_at"),
        Index(
            "idx_user_article_states_bookmarked",
            "user_id",
            "bookmarked_at",
            postgresql_where=text("is_bookmarked = true"),
        ),
        Index("idx_user_article_states_article_id", "article_id"),
    )

    user_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("user_profiles.id", ondelete="CASCADE"),
        primary_key=True,
    )
    article_id: Mapped[str] = mapped_column(
        Uuid(as_uuid=False),
        ForeignKey("articles.id", ondelete="CASCADE"),
        primary_key=True,
    )
    is_read: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    is_bookmarked: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="false"
    )
    bookmarked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    client_updated_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now, onupdate=utc_now
    )


class ProcessingJob(Base):
    """Pipeline execution telemetry and daily AI budget tracking."""

    __tablename__ = "processing_jobs"
    __table_args__ = (
        CheckConstraint(
            "job_type IN ('feed_poll_batch', 'ai_summarize_batch', 'retention_cleanup')",
            name="ck_processing_jobs_job_type",
        ),
        CheckConstraint(
            "status IN ('running', 'completed', 'partial', 'failed')",
            name="ck_processing_jobs_status",
        ),
        Index("idx_processing_jobs_started_at", "started_at"),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_new_uuid)
    job_type: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(String(16), nullable=False)
    feeds_processed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    articles_inserted: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    summaries_generated: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    summaries_failed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_tokens_used: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    error_summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, default=utc_now
    )
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

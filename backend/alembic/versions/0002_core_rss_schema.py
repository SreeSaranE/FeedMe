"""Create core RSS, topics, subscriptions, articles, summaries, and jobs tables.

Revision ID: 0002_core_rss_schema
Revises: 0001_user_profiles
Create Date: 2026-12-02

"""

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision: str = "0002_core_rss_schema"
down_revision: str | None = "0001_user_profiles"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_JSON_TYPE = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")


def upgrade() -> None:
    op.create_table(
        "topics",
        sa.Column("id", sa.String(length=64), primary_key=True, nullable=False),
        sa.Column("label", sa.String(length=100), nullable=False),
        sa.Column("icon", sa.String(length=64), nullable=False),
        sa.Column("relevance_hint", sa.Text(), nullable=False),
        sa.Column("sort_order", sa.SmallInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
    )

    op.create_table(
        "user_topics",
        sa.Column(
            "user_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("user_profiles.id", ondelete="CASCADE"),
            primary_key=True,
            nullable=False,
        ),
        sa.Column(
            "topic_id",
            sa.String(length=64),
            sa.ForeignKey("topics.id", ondelete="CASCADE"),
            primary_key=True,
            nullable=False,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
    )

    op.create_table(
        "rss_sources",
        sa.Column("id", sa.Uuid(as_uuid=False), primary_key=True, nullable=False),
        sa.Column("canonical_url", sa.Text(), nullable=False),
        sa.Column("url_hash", sa.String(length=64), nullable=False, unique=True),
        sa.Column("title", sa.String(length=255), nullable=False),
        sa.Column("site_url", sa.Text(), nullable=True),
        sa.Column("icon_url", sa.Text(), nullable=True),
        sa.Column(
            "default_topic_id",
            sa.String(length=64),
            sa.ForeignKey("topics.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("is_curated", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column(
            "is_default_for_topic", sa.Boolean(), nullable=False, server_default=sa.text("false")
        ),
        sa.Column("is_mixed_topic", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("etag", sa.Text(), nullable=True),
        sa.Column("last_modified", sa.Text(), nullable=True),
        sa.Column(
            "poll_interval_minutes", sa.Integer(), nullable=False, server_default=sa.text("60")
        ),
        sa.Column("last_polled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_new_article_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "next_poll_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column(
            "status", sa.String(length=16), nullable=False, server_default=sa.text("'active'")
        ),
        sa.Column(
            "consecutive_failures", sa.SmallInteger(), nullable=False, server_default=sa.text("0")
        ),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("subscriber_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column(
            "created_by_user_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("user_profiles.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.CheckConstraint(
            "poll_interval_minutes >= 30 AND poll_interval_minutes <= 1440",
            name="ck_rss_sources_poll_interval",
        ),
        sa.CheckConstraint(
            "status IN ('active', 'degraded', 'paused', 'invalid')",
            name="ck_rss_sources_status",
        ),
        sa.CheckConstraint("subscriber_count >= 0", name="ck_rss_sources_subscriber_count"),
    )
    op.create_index(
        "idx_rss_sources_due_poll",
        "rss_sources",
        ["next_poll_at"],
        postgresql_where=sa.text("status IN ('active', 'degraded') AND subscriber_count > 0"),
    )

    op.create_table(
        "user_subscriptions",
        sa.Column("id", sa.Uuid(as_uuid=False), primary_key=True, nullable=False),
        sa.Column(
            "user_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("user_profiles.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "source_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("rss_sources.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("custom_name", sa.String(length=160), nullable=True),
        sa.Column("is_enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("user_id", "source_id", name="uq_user_subscriptions_user_source"),
    )
    op.create_index(
        "idx_user_subscriptions_user_updated",
        "user_subscriptions",
        ["user_id", "updated_at"],
    )
    op.create_index(
        "idx_user_subscriptions_source_active",
        "user_subscriptions",
        ["source_id"],
        postgresql_where=sa.text("deleted_at IS NULL AND is_enabled = true"),
    )

    op.create_table(
        "articles",
        sa.Column("id", sa.Uuid(as_uuid=False), primary_key=True, nullable=False),
        sa.Column(
            "source_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("rss_sources.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("external_guid", sa.Text(), nullable=True),
        sa.Column("canonical_url", sa.Text(), nullable=False),
        sa.Column("url_hash", sa.String(length=64), nullable=False, unique=True),
        sa.Column("content_hash", sa.String(length=64), nullable=True),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("author", sa.String(length=200), nullable=True),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("image_url", sa.Text(), nullable=True),
        sa.Column("raw_excerpt", sa.Text(), nullable=True),
        sa.Column("feed_tags", _JSON_TYPE, nullable=False, server_default=sa.text("'[]'")),
        sa.Column(
            "summary_status",
            sa.String(length=16),
            nullable=False,
            server_default=sa.text("'pending'"),
        ),
        sa.Column("retry_count", sa.SmallInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column("next_retry_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column(
            "fetched_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.CheckConstraint(
            "summary_status IN ('pending', 'processing', 'completed', 'skipped', 'failed')",
            name="ck_articles_summary_status",
        ),
    )
    op.create_index(
        "idx_articles_source_guid",
        "articles",
        ["source_id", "external_guid"],
        unique=True,
        postgresql_where=sa.text("external_guid IS NOT NULL"),
    )
    op.create_index(
        "idx_articles_content_hash",
        "articles",
        ["content_hash"],
        postgresql_where=sa.text("content_hash IS NOT NULL"),
    )
    op.create_index(
        "idx_articles_pending_summary",
        "articles",
        ["next_retry_at", "published_at"],
        postgresql_where=sa.text("summary_status IN ('pending', 'failed')"),
    )
    op.create_index(
        "idx_articles_sync_cursor",
        "articles",
        ["source_id", "updated_at", "id"],
        postgresql_where=sa.text("summary_status = 'completed'"),
    )

    op.create_table(
        "article_summaries",
        sa.Column(
            "article_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("articles.id", ondelete="CASCADE"),
            primary_key=True,
            nullable=False,
        ),
        sa.Column(
            "category_topic_id",
            sa.String(length=64),
            sa.ForeignKey("topics.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("bullet_summary", _JSON_TYPE, nullable=False),
        sa.Column("significance", sa.Text(), nullable=False),
        sa.Column("is_substantive", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("model_used", sa.String(length=120), nullable=False),
        sa.Column("prompt_version", sa.SmallInteger(), nullable=False, server_default=sa.text("1")),
        sa.Column("input_tokens", sa.Integer(), nullable=True),
        sa.Column("output_tokens", sa.Integer(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
    )

    op.create_table(
        "user_article_states",
        sa.Column(
            "user_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("user_profiles.id", ondelete="CASCADE"),
            primary_key=True,
            nullable=False,
        ),
        sa.Column(
            "article_id",
            sa.Uuid(as_uuid=False),
            sa.ForeignKey("articles.id", ondelete="CASCADE"),
            primary_key=True,
            nullable=False,
        ),
        sa.Column("is_read", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("read_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("is_bookmarked", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("bookmarked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
    )
    op.create_index(
        "idx_user_article_states_user_updated",
        "user_article_states",
        ["user_id", "updated_at"],
    )
    op.create_index(
        "idx_user_article_states_bookmarked",
        "user_article_states",
        ["user_id", "bookmarked_at"],
        postgresql_where=sa.text("is_bookmarked = true"),
    )

    op.create_table(
        "processing_jobs",
        sa.Column("id", sa.Uuid(as_uuid=False), primary_key=True, nullable=False),
        sa.Column("job_type", sa.String(length=32), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("feeds_processed", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("articles_inserted", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("summaries_generated", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("summaries_failed", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("total_tokens_used", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("error_summary", sa.Text(), nullable=True),
        sa.Column(
            "started_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("CURRENT_TIMESTAMP"),
        ),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "job_type IN ('feed_poll_batch', 'ai_summarize_batch', 'retention_cleanup')",
            name="ck_processing_jobs_job_type",
        ),
        sa.CheckConstraint(
            "status IN ('running', 'completed', 'partial', 'failed')",
            name="ck_processing_jobs_status",
        ),
    )
    op.create_index("idx_processing_jobs_started_at", "processing_jobs", ["started_at"])

    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(
            """
            DO $$
            BEGIN
                ALTER TABLE public.topics              ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.user_topics         ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.rss_sources         ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.user_subscriptions  ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.articles            ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.article_summaries   ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.user_article_states ENABLE ROW LEVEL SECURITY;
                ALTER TABLE public.processing_jobs     ENABLE ROW LEVEL SECURITY;

                IF EXISTS (
                    SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'
                ) AND EXISTS (
                    SELECT 1 FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'auth' AND p.proname = 'uid'
                ) THEN
                    CREATE POLICY "Users manage own topics" ON public.user_topics
                        FOR ALL TO authenticated
                        USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

                    CREATE POLICY "Users manage own subscriptions" ON public.user_subscriptions
                        FOR ALL TO authenticated
                        USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

                    CREATE POLICY "Users manage own article states" ON public.user_article_states
                        FOR ALL TO authenticated
                        USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

                    CREATE POLICY "Authenticated read topics" ON public.topics
                        FOR SELECT TO authenticated USING (TRUE);

                    CREATE POLICY "Authenticated read rss_sources" ON public.rss_sources
                        FOR SELECT TO authenticated USING (TRUE);

                    CREATE POLICY "Authenticated read articles" ON public.articles
                        FOR SELECT TO authenticated USING (TRUE);

                    CREATE POLICY "Authenticated read article_summaries" ON public.article_summaries
                        FOR SELECT TO authenticated USING (TRUE);
                END IF;
            END
            $$;
            """
        )


def downgrade() -> None:
    op.drop_table("processing_jobs")
    op.drop_table("user_article_states")
    op.drop_table("article_summaries")
    op.drop_table("articles")
    op.drop_table("user_subscriptions")
    op.drop_table("rss_sources")
    op.drop_table("user_topics")
    op.drop_table("topics")

"""Add client_updated_at for offline LWW sync and missing query/FK indexes.

Revision ID: 0005_sync_client_ts_and_indexes
Revises: 0004_lockdown_rls_policies
Create Date: 2026-12-06

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0005_sync_client_ts_and_indexes"
down_revision: str | None = "0004_lockdown_rls_policies"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "user_article_states",
        sa.Column("client_updated_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index(
        "idx_article_summaries_created_at",
        "article_summaries",
        ["created_at"],
    )
    op.create_index(
        "idx_articles_completed_published",
        "articles",
        ["source_id", "published_at", "id"],
        postgresql_where=sa.text("summary_status = 'completed'"),
    )
    op.create_index(
        "idx_articles_published_at",
        "articles",
        ["published_at"],
    )
    op.create_index(
        "idx_user_article_states_article_id",
        "user_article_states",
        ["article_id"],
    )


def downgrade() -> None:
    op.drop_index("idx_user_article_states_article_id", table_name="user_article_states")
    op.drop_index("idx_articles_published_at", table_name="articles")
    op.drop_index("idx_articles_completed_published", table_name="articles")
    op.drop_index("idx_article_summaries_created_at", table_name="article_summaries")
    op.drop_column("user_article_states", "client_updated_at")

"""Add partial index on articles(source_id, published_at) for pending/processing/failed rows.

Revision ID: 0003_pipeline_pending_index
Revises: 0002_core_rss_schema
Create Date: 2026-12-04

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0003_pipeline_pending_index"
down_revision: str | None = "0002_core_rss_schema"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index(
        "idx_articles_source_pending",
        "articles",
        ["source_id", "published_at"],
        postgresql_where=sa.text("summary_status IN ('pending', 'processing', 'failed')"),
    )


def downgrade() -> None:
    op.drop_index("idx_articles_source_pending", table_name="articles")

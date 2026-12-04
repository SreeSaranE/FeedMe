"""Create user_profiles table and RLS policies.

Revision ID: 0001_user_profiles
Revises:
Create Date: 2026-12-02

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0001_user_profiles"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "user_profiles",
        sa.Column("id", sa.Uuid(as_uuid=False), primary_key=True, nullable=False),
        sa.Column("email", sa.String(length=320), nullable=False),
        sa.Column("display_name", sa.String(length=120), nullable=True),
        sa.Column("avatar_url", sa.Text(), nullable=True),
        sa.Column(
            "onboarding_completed",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
        sa.Column(
            "auto_sync_on_start",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("true"),
        ),
        sa.Column(
            "retention_days",
            sa.SmallInteger(),
            nullable=False,
            server_default=sa.text("30"),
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
            "retention_days >= 7 AND retention_days <= 90",
            name="ck_user_profiles_retention_days",
        ),
    )

    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        # Attach FK to Supabase auth.users and enable RLS when running on Supabase
        op.execute(
            """
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.tables
                    WHERE table_schema = 'auth' AND table_name = 'users'
                ) THEN
                    ALTER TABLE public.user_profiles
                        ADD CONSTRAINT fk_user_profiles_auth_users
                        FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
                END IF;

                ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;

                IF EXISTS (
                    SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'
                ) AND EXISTS (
                    SELECT 1 FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'auth' AND p.proname = 'uid'
                ) THEN
                    CREATE POLICY "Users manage own profile"
                        ON public.user_profiles
                        FOR ALL
                        TO authenticated
                        USING (auth.uid() = id)
                        WITH CHECK (auth.uid() = id);
                END IF;
            END
            $$;
            """
        )


def downgrade() -> None:
    op.drop_table("user_profiles")

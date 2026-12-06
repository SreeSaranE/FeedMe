"""Lock down Supabase PostgREST access by dropping permissive authenticated RLS policies.

Revision ID: 0004_lockdown_rls_policies
Revises: 0003_pipeline_pending_index
Create Date: 2026-12-06

"""

from collections.abc import Sequence

from alembic import op

revision: str = "0004_lockdown_rls_policies"
down_revision: str | None = "0003_pipeline_pending_index"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        # FastAPI is the sole API gateway; keeping RLS enabled with no permissive policies
        # enforces default-deny for direct PostgREST access by anon/authenticated roles.
        op.execute(
            """
            DO $$
            BEGIN
                DROP POLICY IF EXISTS "Users manage own profile" ON public.user_profiles;
                DROP POLICY IF EXISTS "Users manage own topics" ON public.user_topics;
                DROP POLICY IF EXISTS "Users manage own subscriptions" ON public.user_subscriptions;
                DROP POLICY IF EXISTS "Users manage own article states"
                    ON public.user_article_states;
                DROP POLICY IF EXISTS "Authenticated read topics" ON public.topics;
                DROP POLICY IF EXISTS "Authenticated read rss_sources" ON public.rss_sources;
                DROP POLICY IF EXISTS "Authenticated read articles" ON public.articles;
                DROP POLICY IF EXISTS "Authenticated read article_summaries"
                    ON public.article_summaries;
            END
            $$;
            """
        )


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(
            """
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'
                ) AND EXISTS (
                    SELECT 1 FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'auth' AND p.proname = 'uid'
                ) THEN
                    CREATE POLICY "Users manage own profile" ON public.user_profiles
                        FOR ALL TO authenticated
                        USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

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

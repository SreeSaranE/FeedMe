import json
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import httpx
from httpx import AsyncClient
from openai import APIStatusError, RateLimitError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.url_safety import canonicalize_url, hash_url
from app.db.base import utc_now
from app.db.models import (
    Article,
    ArticleSummary,
    ProcessingJob,
    RssSource,
    UserArticleState,
    UserProfile,
    UserSubscription,
)
from app.db.seed import seed_catalog
from app.pipeline.summarizer import run_ai_summarization_batch


class _FakeCompletions:
    def __init__(self, responses: list[object]) -> None:
        self._responses = list(responses)
        self.calls = 0

    async def create(self, **_kwargs):
        self.calls += 1
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class _FakeAsyncOpenAI:
    def __init__(self, responses: list[object]) -> None:
        self.completions = _FakeCompletions(responses)
        self.chat = SimpleNamespace(completions=self.completions)

    async def close(self) -> None:
        return None


def _chat_response(payload: dict, *, fenced: bool = False, tokens: tuple[int, int] = (200, 80)):
    content = json.dumps(payload)
    if fenced:
        content = f"```json\n{content}\n```"
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(prompt_tokens=tokens[0], completion_tokens=tokens[1]),
    )


async def _make_source_and_article(
    db: AsyncSession,
    *,
    source: RssSource | None = None,
    url: str,
    title: str = "PostgreSQL 18 Planner",
    content_hash: str | None = None,
    published_offset_days: int = 0,
    summary_status: str = "pending",
) -> tuple[RssSource, Article]:
    if source is None:
        s_url = canonicalize_url(f"https://feed-{uuid4().hex[:8]}.example.com/rss")
        source = RssSource(
            canonical_url=s_url,
            url_hash=hash_url(s_url),
            title="Eng Feed",
            default_topic_id="engineering",
            subscriber_count=1,
        )
        db.add(source)
        await db.flush()

    canon = canonicalize_url(url)
    article = Article(
        source_id=source.id,
        canonical_url=canon,
        url_hash=hash_url(canon),
        content_hash=content_hash,
        title=title,
        published_at=utc_now() - timedelta(days=published_offset_days),
        raw_excerpt="Detailed technical article body about database query planning.",
        summary_status=summary_status,
    )
    db.add(article)
    await db.flush()
    return source, article


async def test_ai_summarizer_generates_skips_and_reuses_syndicated(
    db_session: AsyncSession,
) -> None:
    await seed_catalog(db_session)
    shared_hash = "a" * 64

    src, art1 = await _make_source_and_article(
        db_session, url="https://ex.com/a1", title="Article 1", content_hash=shared_hash
    )
    _, art2 = await _make_source_and_article(
        db_session,
        source=src,
        url="https://ex.com/a2",
        title="Article 1 Syndicated",
        content_hash=shared_hash,
    )
    _, art3 = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/a3", title="Weekly Thread"
    )
    # Order deterministic: art1 newest, then art2, then art3
    now = utc_now()
    art1.published_at = now
    art2.published_at = now - timedelta(minutes=5)
    art3.published_at = now - timedelta(minutes=10)
    await db_session.commit()

    fake_ai = _FakeAsyncOpenAI(
        [
            _chat_response(
                {
                    "is_substantive": True,
                    "category": "engineering",
                    "bullet_summary": ["Fact 1", "Fact 2", "Fact 3"],
                    "significance": "Improves query planner latency significantly.",
                },
                fenced=True,
                tokens=(300, 120),
            ),
            _chat_response(
                {
                    "is_substantive": False,
                    "category": "engineering",
                    "bullet_summary": [],
                    "significance": "",
                }
            ),
        ]
    )

    result = await run_ai_summarization_batch(
        db_session, ai_client=fake_ai, pacing_seconds=0.0
    )

    assert result.status == "completed"
    assert result.summaries_generated == 1
    assert result.summaries_reused == 1
    assert result.summaries_skipped == 1
    assert result.summaries_failed == 0
    assert result.total_tokens_used == 700
    assert fake_ai.completions.calls == 2  # art2 reused art1's summary without an LLM call

    await db_session.refresh(art1)
    await db_session.refresh(art2)
    await db_session.refresh(art3)
    assert art1.summary_status == "completed"
    assert art2.summary_status == "completed"
    assert art3.summary_status == "skipped"

    sum2 = (
        await db_session.execute(select(ArticleSummary).where(ArticleSummary.article_id == art2.id))
    ).scalar_one()
    assert sum2.bullet_summary == ["Fact 1", "Fact 2", "Fact 3"]
    assert sum2.model_used.endswith(":reused")


async def test_ai_summarizer_handles_429_503_and_daily_budget(
    db_session: AsyncSession,
) -> None:
    await seed_catalog(db_session)
    src, art1 = await _make_source_and_article(db_session, url="https://ex.com/r1", title="R1")
    _, art2 = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/r2", title="R2"
    )
    now = utc_now()
    art1.published_at = now
    art2.published_at = now - timedelta(minutes=1)
    await db_session.commit()

    # 1. 429 stops batch immediately without burning retry_count
    req = httpx.Request("POST", "https://ai.example/v1/chat/completions")
    err_429 = RateLimitError("rate limited", response=httpx.Response(429, request=req), body=None)
    fake_429 = _FakeAsyncOpenAI([err_429])

    res_429 = await run_ai_summarization_batch(db_session, ai_client=fake_429, pacing_seconds=0.0)
    assert res_429.status == "failed"
    assert fake_429.completions.calls == 1
    await db_session.refresh(art1)
    assert art1.retry_count == 0
    assert art1.next_retry_at is not None

    # 2. 503 increments retry_count and sets backoff
    art1.next_retry_at = None
    await db_session.commit()
    err_503 = APIStatusError("upstream down", response=httpx.Response(503, request=req), body=None)
    fake_503 = _FakeAsyncOpenAI([err_503, err_503])

    res_503 = await run_ai_summarization_batch(db_session, ai_client=fake_503, pacing_seconds=0.0)
    assert res_503.summaries_failed == 2
    await db_session.refresh(art1)
    assert art1.retry_count == 1
    assert art1.summary_status == "failed"
    assert art1.next_retry_at is not None

    # 3. Exhausted daily budget returns budget_exhausted without calling AI
    db_session.add(
        ProcessingJob(
            job_type="ai_summarize_batch",
            status="completed",
            summaries_generated=get_settings().max_daily_ai_summaries,
            started_at=utc_now(),
        )
    )
    await db_session.commit()

    res_budget = await run_ai_summarization_batch(
        db_session, ai_client=_FakeAsyncOpenAI([]), pacing_seconds=0.0
    )
    assert res_budget.status == "budget_exhausted"


async def test_retention_cleanup_prunes_old_unbookmarked_only(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    db_session.add(UserProfile(id=user_id, email="keep@example.com"))
    src, old_unbookmarked = await _make_source_and_article(
        db_session, url="https://ex.com/old1", published_offset_days=60
    )
    _, old_bookmarked = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/old2", published_offset_days=60
    )
    _, recent = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/recent", published_offset_days=2
    )
    db_session.add(
        UserArticleState(user_id=user_id, article_id=old_bookmarked.id, is_bookmarked=True)
    )
    db_session.add(
        ProcessingJob(
            job_type="feed_poll_batch",
            status="completed",
            started_at=utc_now() - timedelta(days=20),
        )
    )
    await db_session.commit()

    resp = await client.post(
        "/internal/jobs/cleanup",
        headers={"X-Cron-Secret": get_settings().cron_secret},
    )
    assert resp.status_code == 200
    assert resp.json()["articles_deleted"] == 1
    assert resp.json()["jobs_deleted"] == 1

    remaining_ids = {
        a.id for a in (await db_session.execute(select(Article))).scalars().all()
    }
    assert old_unbookmarked.id not in remaining_ids
    assert old_bookmarked.id in remaining_ids
    assert recent.id in remaining_ids


async def test_articles_states_batch_and_incremental_sync(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src, art1 = await _make_source_and_article(
        db_session,
        url="https://ex.com/sync1",
        title="Rust Async Runtime",
        summary_status="completed",
    )
    _, art2 = await _make_source_and_article(
        db_session,
        source=src,
        url="https://ex.com/sync2",
        title="Postgres Indexing",
        summary_status="completed",
    )
    now = utc_now()
    art1.published_at = now
    art1.updated_at = now
    art2.published_at = now - timedelta(minutes=10)
    art2.updated_at = now - timedelta(minutes=10)

    db_session.add(
        ArticleSummary(
            article_id=art1.id,
            category_topic_id="engineering",
            bullet_summary=["Async I/O", "Zero-copy"],
            significance="Speeds up high-concurrency servers.",
            model_used="fast-model",
        )
    )
    db_session.add(
        ArticleSummary(
            article_id=art2.id,
            category_topic_id="engineering",
            bullet_summary=["Skip scans", "Lower RAM"],
            significance="Cuts index bloat.",
            model_used="fast-model",
        )
    )
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))
    await db_session.commit()

    # 1. Cursor-paginated GET /api/v1/articles
    page1 = await client.get("/api/v1/articles?limit=1", headers=headers)
    assert page1.status_code == 200
    assert len(page1.json()["items"]) == 1
    assert page1.json()["has_more"] is True
    cursor = page1.json()["next_cursor"]

    page2 = await client.get(f"/api/v1/articles?limit=1&cursor={cursor}", headers=headers)
    assert page2.status_code == 200
    assert len(page2.json()["items"]) == 1
    assert page2.json()["has_more"] is False
    assert page2.json()["items"][0]["id"] != page1.json()["items"][0]["id"]

    # 2. Article detail includes raw_excerpt
    detail = await client.get(f"/api/v1/articles/{art1.id}", headers=headers)
    assert detail.status_code == 200
    assert detail.json()["raw_excerpt"] is not None

    # 3. Batch state upsert with last-write-wins
    t_new = utc_now()
    t_old = t_new - timedelta(minutes=5)
    b1 = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={
            "updates": [
                {
                    "article_id": art1.id,
                    "is_read": True,
                    "is_bookmarked": True,
                    "client_updated_at": t_new.isoformat(),
                }
            ]
        },
    )
    assert b1.status_code == 200
    assert b1.json()["applied"] == 1

    # Older offline mutation must NOT overwrite newer bookmark/read state
    b2 = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={
            "updates": [
                {
                    "article_id": art1.id,
                    "is_read": False,
                    "is_bookmarked": False,
                    "client_updated_at": t_old.isoformat(),
                }
            ]
        },
    )
    assert b2.status_code == 200
    assert b2.json()["applied"] == 0

    # 4. Initial sync returns subscriptions, articles, and states
    sync1 = await client.get("/api/v1/sync", headers=headers)
    assert sync1.status_code == 200
    s1_data = sync1.json()
    assert len(s1_data["subscriptions"]) == 1
    assert len(s1_data["articles"]) == 2
    assert len(s1_data["article_states"]) == 1
    assert s1_data["article_states"][0]["is_bookmarked"] is True

    # 5. Incremental delta sync since server_time returns empty delta
    sync2 = await client.get(
        "/api/v1/sync",
        params={"since": s1_data["server_time"]},
        headers=headers,
    )
    assert sync2.status_code == 200
    assert sync2.json()["articles"] == []
    assert sync2.json()["article_states"] == []


async def test_article_detail_authz_custom_name_and_bookmarked_disabled_feed(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    u1_id = str(uuid4())
    u2_id = str(uuid4())
    u1_headers = {"Authorization": f"Bearer {mock_jwks(user_id=u1_id)}"}
    u2_headers = {"Authorization": f"Bearer {mock_jwks(user_id=u2_id)}"}
    assert (await client.get("/api/v1/me", headers=u1_headers)).status_code == 200
    assert (await client.get("/api/v1/me", headers=u2_headers)).status_code == 200

    src, art = await _make_source_and_article(
        db_session,
        url="https://private.example.com/secret-post",
        title="Private Feed Article",
        summary_status="completed",
    )
    db_session.add(
        ArticleSummary(
            article_id=art.id,
            category_topic_id="engineering",
            bullet_summary=["Private bullet"],
            significance="Private significance.",
            model_used="fast-model",
        )
    )
    sub = UserSubscription(
        user_id=u1_id,
        source_id=src.id,
        custom_name="My Custom Feed",
        is_enabled=True,
    )
    db_session.add(sub)
    db_session.add(UserArticleState(user_id=u1_id, article_id=art.id, is_bookmarked=True))
    await db_session.commit()

    # Subscribed user sees detail with their custom_name
    d1 = await client.get(f"/api/v1/articles/{art.id}", headers=u1_headers)
    assert d1.status_code == 200
    assert d1.json()["source_name"] == "My Custom Feed"

    # Unsubscribed, unbookmarked user cannot read another user's feed article
    d2 = await client.get(f"/api/v1/articles/{art.id}", headers=u2_headers)
    assert d2.status_code == 404

    # Disabling the feed still preserves bookmarked articles in bookmarked_only=true & detail
    sub.is_enabled = False
    await db_session.commit()

    bm_list = await client.get("/api/v1/articles?bookmarked_only=true", headers=u1_headers)
    assert bm_list.status_code == 200
    assert [item["id"] for item in bm_list.json()["items"]] == [str(art.id)]
    assert bm_list.json()["items"][0]["source_name"] == "My Custom Feed"

    d1_after = await client.get(f"/api/v1/articles/{art.id}", headers=u1_headers)
    assert d1_after.status_code == 200


async def test_states_batch_clamps_future_client_timestamp(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src, art = await _make_source_and_article(
        db_session,
        url="https://ex.com/future-ts",
        title="Future TS Article",
        summary_status="completed",
    )
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))
    await db_session.commit()

    far_future = utc_now() + timedelta(days=365)
    r1 = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={
            "updates": [
                {
                    "article_id": str(art.id),
                    "is_read": True,
                    "client_updated_at": far_future.isoformat(),
                }
            ]
        },
    )
    assert r1.status_code == 200
    assert r1.json()["applied"] == 1

    # A subsequent update at current server time must NOT be locked out by the far-future ts
    r2 = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={
            "updates": [
                {
                    "article_id": str(art.id),
                    "is_read": False,
                    "client_updated_at": utc_now().isoformat(),
                }
            ]
        },
    )
    assert r2.status_code == 200
    assert r2.json()["applied"] == 1

    # Delta sync using server_time returned by r2 must NOT infinitely replay the clamped row
    sync_resp = await client.get(
        "/api/v1/sync",
        params={"since": r2.json()["server_time"]},
        headers=headers,
    )
    assert sync_resp.status_code == 200
    assert sync_resp.json()["article_states"] == []


async def test_daily_budget_counts_realtime_non_reused_article_summaries(
    db_session: AsyncSession,
) -> None:
    from app.pipeline.summarizer import _today_summaries_used

    await seed_catalog(db_session)
    src, art1 = await _make_source_and_article(
        db_session, url="https://ex.com/budget-1", summary_status="completed"
    )
    _, art2 = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/budget-2", summary_status="completed"
    )
    db_session.add(
        ArticleSummary(
            article_id=art1.id,
            category_topic_id="engineering",
            bullet_summary=["B1"],
            significance="S1",
            model_used="fast-model",
        )
    )
    db_session.add(
        ArticleSummary(
            article_id=art2.id,
            category_topic_id="engineering",
            bullet_summary=["B1"],
            significance="S1",
            model_used="fast-model:reused",
        )
    )
    await db_session.commit()

    # Counts art1 (real LLM summary) even with 0 completed ProcessingJobs; ignores :reused art2
    assert await _today_summaries_used(db_session) == 1


async def test_sync_continuation_omits_subs_and_delta_propagates_source_update(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src, art1 = await _make_source_and_article(
        db_session, url="https://ex.com/pg-1", title="Page 1", summary_status="completed"
    )
    _, art2 = await _make_source_and_article(
        db_session,
        source=src,
        url="https://ex.com/pg-2",
        title="Page 2",
        summary_status="completed",
    )
    now = utc_now()
    art1.updated_at = now
    art2.updated_at = now - timedelta(minutes=5)
    for art in (art1, art2):
        db_session.add(
            ArticleSummary(
                article_id=art.id,
                category_topic_id="engineering",
                bullet_summary=["B1"],
                significance="S1",
                model_used="fast-model",
            )
        )
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))
    db_session.add(UserArticleState(user_id=user_id, article_id=art1.id, is_read=True))
    await db_session.commit()

    # Page 1 includes subscriptions and states
    p1 = await client.get("/api/v1/sync?limit=1", headers=headers)
    assert p1.status_code == 200
    d1 = p1.json()
    assert len(d1["subscriptions"]) == 1
    assert len(d1["article_states"]) == 1
    assert d1["has_more"] is True

    # Page 2 (cursor continuation) omits redundant subscriptions & states
    p2 = await client.get(
        "/api/v1/sync", params={"limit": 1, "cursor": d1["next_cursor"]}, headers=headers
    )
    assert p2.status_code == 200
    d2 = p2.json()
    assert d2["subscriptions"] == []
    assert d2["article_states"] == []
    assert len(d2["articles"]) == 1

    # Updating RssSource status propagates via delta sync even when UserSubscription is untouched
    src.status = "degraded"
    src.updated_at = utc_now() + timedelta(seconds=2)
    await db_session.commit()

    delta = await client.get(
        "/api/v1/sync", params={"since": d1["server_time"]}, headers=headers
    )
    assert delta.status_code == 200
    assert len(delta.json()["subscriptions"]) == 1
    assert delta.json()["subscriptions"][0]["status"] == "degraded"


async def test_states_batch_blocks_unsubscribed_private_article_bola(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    """Unsubscribed users must not bookmark/read another user's private feed article."""
    await seed_catalog(db_session)
    u1_id = str(uuid4())
    u2_id = str(uuid4())
    u1_headers = {"Authorization": f"Bearer {mock_jwks(user_id=u1_id)}"}
    u2_headers = {"Authorization": f"Bearer {mock_jwks(user_id=u2_id)}"}
    assert (await client.get("/api/v1/me", headers=u1_headers)).status_code == 200
    assert (await client.get("/api/v1/me", headers=u2_headers)).status_code == 200

    src, art = await _make_source_and_article(
        db_session,
        url="https://private-bola.example.com/secret-1",
        title="Secret Custom Article",
        summary_status="completed",
    )
    db_session.add(
        ArticleSummary(
            article_id=art.id,
            category_topic_id="engineering",
            bullet_summary=["Private detail"],
            significance="Private significance.",
            model_used="fast-model",
        )
    )
    sub = UserSubscription(user_id=u1_id, source_id=src.id, is_enabled=True)
    db_session.add(sub)
    await db_session.commit()

    # User 2 attempts to bookmark User 1's private article -> ignored (applied=0)
    attack = await client.post(
        "/api/v1/article-states/batch",
        headers=u2_headers,
        json={"updates": [{"article_id": str(art.id), "is_bookmarked": True, "is_read": True}]},
    )
    assert attack.status_code == 200
    assert attack.json()["applied"] == 0

    # User 2 still cannot read detail or see it in bookmarked_only list
    assert (await client.get(f"/api/v1/articles/{art.id}", headers=u2_headers)).status_code == 404
    bm = await client.get("/api/v1/articles?bookmarked_only=true", headers=u2_headers)
    assert bm.status_code == 200
    assert bm.json()["items"] == []

    # User 1 bookmarks the article, then deletes the subscription; User 1 can still unbookmark it
    ok_bm = await client.post(
        "/api/v1/article-states/batch",
        headers=u1_headers,
        json={"updates": [{"article_id": str(art.id), "is_bookmarked": True}]},
    )
    assert ok_bm.status_code == 200
    assert ok_bm.json()["applied"] == 1

    assert (
        await client.delete(f"/api/v1/subscriptions/{sub.id}", headers=u1_headers)
    ).status_code == 200

    unbm = await client.post(
        "/api/v1/article-states/batch",
        headers=u1_headers,
        json={"updates": [{"article_id": str(art.id), "is_bookmarked": False}]},
    )
    assert unbm.status_code == 200
    assert unbm.json()["applied"] == 1


async def test_delayed_offline_state_upload_visible_to_other_device_sync(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    """Offline mutation with older client_updated_at must still sync via server updated_at."""
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src, art = await _make_source_and_article(
        db_session,
        url="https://ex.com/offline-sync-1",
        title="Offline Sync Article",
        summary_status="completed",
    )
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))
    await db_session.commit()

    # Device B syncs at T2 (no states yet)
    sync_b1 = await client.get("/api/v1/sync", headers=headers)
    assert sync_b1.status_code == 200
    t2 = sync_b1.json()["server_time"]

    # Device A later uploads an offline bookmark made 10 minutes earlier (T1 < T2)
    t1 = utc_now() - timedelta(minutes=10)
    up = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={
            "updates": [
                {
                    "article_id": str(art.id),
                    "is_bookmarked": True,
                    "client_updated_at": t1.isoformat(),
                }
            ]
        },
    )
    assert up.status_code == 200
    assert up.json()["applied"] == 1

    # Device B's delta sync since T2 MUST receive Device A's delayed offline bookmark
    sync_b2 = await client.get("/api/v1/sync", params={"since": t2}, headers=headers)
    assert sync_b2.status_code == 200
    states = sync_b2.json()["article_states"]
    assert len(states) == 1
    assert states[0]["article_id"] == str(art.id)
    assert states[0]["is_bookmarked"] is True


async def test_retention_cleanup_reconciles_drifted_subscriber_count(
    client: AsyncClient,
    db_session: AsyncSession,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    db_session.add(UserProfile(id=user_id, email="drift@example.com"))
    src_url = canonicalize_url("https://drift.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Drift Feed",
        subscriber_count=99,
    )
    db_session.add(source)
    await db_session.flush()
    db_session.add(UserSubscription(user_id=user_id, source_id=source.id, is_enabled=True))
    await db_session.commit()

    resp = await client.post(
        "/internal/jobs/cleanup",
        headers={"X-Cron-Secret": get_settings().cron_secret},
    )
    assert resp.status_code == 200

    await db_session.refresh(source)
    assert source.subscriber_count == 1


async def test_sync_preserves_bookmarked_articles_from_disabled_feed(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    """Initial sync must return bookmarked articles even when their feed is disabled."""
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src, art = await _make_source_and_article(
        db_session,
        url="https://ex.com/disabled-bm-1",
        title="Old Bookmarked Story",
        published_offset_days=30,
        summary_status="completed",
    )
    art.updated_at = utc_now() - timedelta(days=30)
    db_session.add(
        ArticleSummary(
            article_id=art.id,
            category_topic_id="engineering",
            bullet_summary=["Keep forever"],
            significance="Bookmarked across devices.",
            model_used="fast-model",
        )
    )
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=False))
    db_session.add(UserArticleState(user_id=user_id, article_id=art.id, is_bookmarked=True))
    await db_session.commit()

    sync_resp = await client.get("/api/v1/sync", headers=headers)
    assert sync_resp.status_code == 200
    data = sync_resp.json()
    assert [a["id"] for a in data["articles"]] == [str(art.id)]
    assert [s["article_id"] for s in data["article_states"]] == [str(art.id)]


async def test_articles_list_filters_topic_source_unread_and_search(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src1, art1 = await _make_source_and_article(
        db_session,
        url="https://ex.com/filter-1",
        title="Kubernetes Scheduler Deep Dive",
        summary_status="completed",
    )
    src2, art2 = await _make_source_and_article(
        db_session,
        url="https://ex.com/filter-2",
        title="CRISPR Gene Therapy Breakthrough",
        summary_status="completed",
    )
    db_session.add(
        ArticleSummary(
            article_id=art1.id,
            category_topic_id="engineering",
            bullet_summary=["Pod placement"],
            significance="Reduces cluster scheduling latency.",
            model_used="fast-model",
        )
    )
    db_session.add(
        ArticleSummary(
            article_id=art2.id,
            category_topic_id="science",
            bullet_summary=["Clinical trial"],
            significance="Promising gene editing results.",
            model_used="fast-model",
        )
    )
    db_session.add(UserSubscription(user_id=user_id, source_id=src1.id, is_enabled=True))
    db_session.add(UserSubscription(user_id=user_id, source_id=src2.id, is_enabled=True))
    db_session.add(UserArticleState(user_id=user_id, article_id=art1.id, is_read=True))
    await db_session.commit()

    r_topic = await client.get("/api/v1/articles?topic_id=science", headers=headers)
    assert [i["id"] for i in r_topic.json()["items"]] == [str(art2.id)]

    r_source = await client.get(f"/api/v1/articles?source_id={src1.id}", headers=headers)
    assert [i["id"] for i in r_source.json()["items"]] == [str(art1.id)]

    r_unread = await client.get("/api/v1/articles?unread_only=true", headers=headers)
    assert [i["id"] for i in r_unread.json()["items"]] == [str(art2.id)]

    r_search = await client.get("/api/v1/articles?q=Kubernetes", headers=headers)
    assert [i["id"] for i in r_search.json()["items"]] == [str(art1.id)]


async def test_ai_summarizer_aborts_on_auth_error_and_releases_claims(
    db_session: AsyncSession,
) -> None:
    from openai import AuthenticationError

    await seed_catalog(db_session)
    src, art1 = await _make_source_and_article(db_session, url="https://ex.com/auth1", title="A1")
    _, art2 = await _make_source_and_article(
        db_session, source=src, url="https://ex.com/auth2", title="A2"
    )
    await db_session.commit()

    req = httpx.Request("POST", "https://ai.example/v1/chat/completions")
    auth_err = AuthenticationError(
        "invalid key", response=httpx.Response(401, request=req), body=None
    )
    fake_ai = _FakeAsyncOpenAI([auth_err])

    res = await run_ai_summarization_batch(db_session, ai_client=fake_ai, pacing_seconds=0.0)
    assert res.status == "failed"
    assert fake_ai.completions.calls == 1

    await db_session.refresh(art1)
    await db_session.refresh(art2)
    assert art1.summary_status == "pending"
    assert art2.summary_status == "pending"

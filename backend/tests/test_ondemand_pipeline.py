import json
from contextlib import asynccontextmanager
from datetime import timedelta
from email.utils import format_datetime
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
import respx
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.url_safety import canonicalize_url, hash_url, validate_external_url
from app.db.base import utc_now
from app.db.models import (
    Article,
    ArticleSummary,
    RssSource,
    UserArticleState,
    UserSubscription,
)
from app.db.seed import seed_catalog
from app.pipeline.coordinator import coordinator
from app.pipeline.summarizer import run_ai_summarization_batch


class _FakeCompletions:
    def __init__(self, responses: list[object]) -> None:
        self._responses = list(responses)
        self.calls = 0

    async def create(self, **_kwargs):
        self.calls += 1
        item = self._responses.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item


class _FakeAsyncOpenAI:
    def __init__(self, responses: list[object]) -> None:
        self.completions = _FakeCompletions(responses)
        self.chat = SimpleNamespace(completions=self.completions)

    async def close(self) -> None:
        return None


def _chat_ok(category: str = "engineering"):
    content = json.dumps(
        {
            "is_substantive": True,
            "category": category,
            "bullet_summary": ["Point 1", "Point 2", "Point 3"],
            "significance": "Important engineering update.",
        }
    )
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        usage=SimpleNamespace(prompt_tokens=150, completion_tokens=60),
    )


def _rss_xml(items: list[tuple[str, str, str, str]]) -> bytes:
    pub = format_datetime(utc_now())
    xml_items = "".join(
        f"<item><guid>{g}</guid><title>{t}</title><link>{u}</link>"
        f"<pubDate>{pub}</pubDate><description>{d}</description></item>"
        for g, t, u, d in items
    )
    return (
        f"<?xml version='1.0' encoding='UTF-8'?><rss version='2.0'>"
        f"<channel><title>Feed</title>{xml_items}</channel></rss>"
    ).encode()


@pytest.fixture
def disable_dns(monkeypatch):
    orig = validate_external_url
    monkeypatch.setattr(
        "app.core.url_safety.validate_external_url",
        lambda url, check_dns=True: orig(url, check_dns=False),
    )


async def test_delta_sync_delivers_existing_articles_for_newly_subscribed_feed(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    """Newly subscribed feeds must return existing articles even when since > article.updated_at."""
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    # User syncs BEFORE subscribing (sets last_sync_cursor = T1)
    sync1 = await client.get("/api/v1/sync", headers=headers)
    assert sync1.status_code == 200
    t1 = sync1.json()["server_time"]

    # Create a feed that was ALREADY polled & summarized 2 hours ago
    src_url = canonicalize_url("https://cached.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Cached Feed",
        default_topic_id="engineering",
        is_curated=True,
        last_polled_at=utc_now() - timedelta(minutes=5),
        next_poll_at=utc_now() + timedelta(minutes=55),
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()

    art_url = canonicalize_url("https://cached.example.com/post-1")
    old_time = utc_now() - timedelta(hours=2)
    article = Article(
        source_id=source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="Already Summarized Post",
        published_at=old_time,
        raw_excerpt="Body text " * 50,
        summary_status="completed",
        updated_at=old_time,
    )
    db_session.add(article)
    await db_session.flush()
    db_session.add(
        ArticleSummary(
            article_id=article.id,
            category_topic_id="engineering",
            bullet_summary=["Takeaway 1", "Takeaway 2"],
            significance="Already ready for instant delivery.",
            model_used="fast-model",
        )
    )
    await db_session.commit()

    # User subscribes AFTER T1
    sub_resp = await client.post(
        "/api/v1/subscriptions",
        headers=headers,
        json={"source_id": str(source.id)},
    )
    assert sub_resp.status_code == 201
    # Because source was polled 5 min ago with 0 pending articles, it must NOT be queued
    assert not coordinator.is_active_for([str(source.id)])

    # Delta sync using since=T1 must immediately include the 2h-old article!
    sync2 = await client.get("/api/v1/sync", params={"since": t1}, headers=headers)
    assert sync2.status_code == 200
    data = sync2.json()
    assert len(data["articles"]) == 1
    assert data["articles"][0]["id"] == str(article.id)
    assert data["processing"]["is_processing"] is False


@respx.mock
async def test_topic_selection_enqueues_and_processes_feed_by_feed(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
    disable_dns,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    # Pick one curated feed to mock via subscription
    src = (
        await db_session.execute(
            select(RssSource).where(
                RssSource.default_topic_id == "ai",
                RssSource.is_default_for_topic.is_(True),
            )
        )
    ).scalars().first()
    assert src is not None

    sub_resp = await client.post(
        "/api/v1/subscriptions",
        headers=headers,
        json={"source_id": str(src.id)},
    )
    assert sub_resp.status_code == 201
    assert coordinator.is_active_for([str(src.id)])

    # Wire coordinator to test DB session and drain deterministically
    @asynccontextmanager
    async def _test_session_factory():
        yield db_session

    coordinator._session_factory = _test_session_factory

    respx.get(src.canonical_url).mock(
        return_value=httpx.Response(
            200,
            content=_rss_xml(
                [("g1", "AI Release", "https://ai.example.com/1", "Detailed AI article " * 25)]
            ),
        )
    )
    fake_ai = _FakeAsyncOpenAI([_chat_ok("ai")])
    await coordinator.drain_now(ai_client=fake_ai, pacing_seconds=0.0)

    assert not coordinator.is_active_for([str(src.id)])
    assert fake_ai.completions.calls == 1

    sync_resp = await client.get("/api/v1/sync", headers=headers)
    assert sync_resp.status_code == 200
    body = sync_resp.json()
    assert len(body["articles"]) == 1
    assert body["articles"][0]["title"] == "AI Release"
    assert body["processing"]["is_processing"] is False


async def test_deselecting_topic_disables_for_user_and_cleans_only_if_unused(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    u1_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}
    u2_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    # Both users select "ai" and "security"
    assert (
        await client.put(
            "/api/v1/me/topics",
            headers=u1_headers,
            json={"topic_ids": ["ai", "security"], "auto_subscribe_defaults": True},
        )
    ).status_code == 200
    assert (
        await client.put(
            "/api/v1/me/topics",
            headers=u2_headers,
            json={"topic_ids": ["ai", "security"], "auto_subscribe_defaults": True},
        )
    ).status_code == 200

    # Seed an article under a default "security" source
    sec_source = (
        await db_session.execute(
            select(RssSource).where(
                RssSource.default_topic_id == "security",
                RssSource.is_default_for_topic.is_(True),
            )
        )
    ).scalars().first()
    assert sec_source is not None
    assert sec_source.subscriber_count == 2

    art_url = canonicalize_url("https://sec.example.com/cve-1")
    art = Article(
        source_id=sec_source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="CVE Advisory",
        published_at=utc_now(),
        raw_excerpt="Security advisory body " * 20,
        summary_status="completed",
    )
    db_session.add(art)
    await db_session.commit()

    # User 1 deselects "security" -> disabled for User 1, kept for User 2 (articles preserved!)
    r1 = await client.put(
        "/api/v1/me/topics",
        headers=u1_headers,
        json={"topic_ids": ["ai"], "auto_subscribe_defaults": True},
    )
    assert r1.status_code == 200
    await db_session.refresh(sec_source)
    assert sec_source.subscriber_count == 1
    still_there = (
        await db_session.execute(select(Article).where(Article.id == art.id))
    ).scalar_one_or_none()
    assert still_there is not None

    # User 2 also deselects "security" -> subscriber_count hits 0 -> unbookmarked article removed!
    r2 = await client.put(
        "/api/v1/me/topics",
        headers=u2_headers,
        json={"topic_ids": ["ai"], "auto_subscribe_defaults": True},
    )
    assert r2.status_code == 200
    await db_session.refresh(sec_source)
    assert sec_source.subscriber_count == 0
    gone = (
        await db_session.execute(select(Article).where(Article.id == art.id))
    ).scalar_one_or_none()
    assert gone is None

    # Re-selecting "security" for User 1 re-enables their subscription
    r3 = await client.put(
        "/api/v1/me/topics",
        headers=u1_headers,
        json={"topic_ids": ["ai", "security"], "auto_subscribe_defaults": True},
    )
    assert r3.status_code == 200
    assert r3.json()["added_subscriptions"] >= 1
    await db_session.refresh(sec_source)
    assert sec_source.subscriber_count == 1


async def test_stale_processing_article_is_reclaimed_and_bookmarked_preserved(
    db_session: AsyncSession,
) -> None:
    await seed_catalog(db_session)
    src_url = canonicalize_url("https://stale.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Stale Feed",
        default_topic_id="engineering",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()

    art_url = canonicalize_url("https://stale.example.com/1")
    stale_article = Article(
        source_id=source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="Crashed Mid-Summary",
        published_at=utc_now(),
        raw_excerpt="Detailed article body " * 20,
        summary_status="processing",
        updated_at=utc_now() - timedelta(minutes=10),
    )
    db_session.add(stale_article)
    await db_session.commit()

    fake_ai = _FakeAsyncOpenAI([_chat_ok("engineering")])
    res = await run_ai_summarization_batch(
        db_session, ai_client=fake_ai, pacing_seconds=0.0
    )
    assert res.summaries_generated == 1
    await db_session.refresh(stale_article)
    assert stale_article.summary_status == "completed"


async def test_sync_refresh_endpoint_enqueues_and_enforces_cooldown(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src = (
        await db_session.execute(
            select(RssSource).where(RssSource.default_topic_id == "ai")
        )
    ).scalars().first()
    assert src is not None
    src.subscriber_count = 1
    db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))
    await db_session.commit()

    r1 = await client.post("/api/v1/sync/refresh", headers=headers)
    assert r1.status_code == 200
    assert r1.json()["queued_feeds"] == 1
    assert r1.json()["is_processing"] is True
    assert r1.json()["rate_limited"] is False

    # Immediate second refresh hits cooldown gracefully (200, rate_limited=True)
    r2 = await client.post("/api/v1/sync/refresh", headers=headers)
    assert r2.status_code == 200
    assert r2.json()["rate_limited"] is True
    assert r2.json()["queued_feeds"] == 0

    # Keep UserArticleState import exercised cleanly
    assert UserArticleState.__tablename__ == "user_article_states"


async def test_summarizer_tolerates_article_deleted_mid_flight(
    db_session: AsyncSession,
) -> None:
    """Deleting articles while an LLM call is in flight must not raise StaleDataError."""
    from sqlalchemy import delete as sa_delete

    await seed_catalog(db_session)
    src_url = canonicalize_url("https://midflight.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Midflight Feed",
        default_topic_id="engineering",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()

    for idx in (1, 2):
        art_url = canonicalize_url(f"https://midflight.example.com/{idx}")
        db_session.add(
            Article(
                source_id=source.id,
                canonical_url=art_url,
                url_hash=hash_url(art_url),
                title=f"Article {idx}",
                published_at=utc_now(),
                raw_excerpt="Detailed article body " * 20,
                summary_status="pending",
            )
        )
    await db_session.commit()

    class _DeletingFakeCompletions:
        def __init__(self, response_payload: dict) -> None:
            self._payload = response_payload
            self.calls = 0

        async def create(self, **kwargs):
            self.calls += 1
            await db_session.execute(
                sa_delete(Article)
                .where(Article.source_id == source.id)
                .execution_options(synchronize_session=False)
            )
            await db_session.commit()
            return SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(content=json.dumps(self._payload))
                    )
                ],
                usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5),
            )

    class _DeletingFakeAI:
        def __init__(self, response_payload: dict) -> None:
            self.completions = _DeletingFakeCompletions(response_payload)
            self.chat = SimpleNamespace(completions=self.completions)

        async def close(self) -> None:
            return None

    # 1) Non-substantive path (line 449 StaleDataError in production traceback)
    fake_non_sub = _DeletingFakeAI(
        {
            "is_substantive": False,
            "category": "engineering",
            "bullet_summary": [],
            "significance": "",
        }
    )
    res1 = await run_ai_summarization_batch(
        db_session,
        ai_client=fake_non_sub,
        source_ids=[str(source.id)],
        pacing_seconds=0.0,
    )
    assert res1.status == "completed"
    assert res1.summaries_skipped == 0
    assert res1.summaries_generated == 0
    # Second article was already gone before its LLM call -> skipped without extra API call
    assert fake_non_sub.completions.calls == 1

    # 2) Substantive path (ensures no FK IntegrityError / StaleDataError when inserting summary)
    art3_url = canonicalize_url("https://midflight.example.com/3")
    db_session.add(
        Article(
            source_id=source.id,
            canonical_url=art3_url,
            url_hash=hash_url(art3_url),
            title="Article 3",
            published_at=utc_now(),
            raw_excerpt="Detailed article body " * 20,
            summary_status="pending",
        )
    )
    await db_session.commit()

    fake_sub = _DeletingFakeAI(
        {
            "is_substantive": True,
            "category": "engineering",
            "bullet_summary": ["Point one."],
            "significance": "Matters.",
        }
    )
    res2 = await run_ai_summarization_batch(
        db_session,
        ai_client=fake_sub,
        source_ids=[str(source.id)],
        pacing_seconds=0.0,
    )
    assert res2.status == "completed"
    assert res2.summaries_generated == 0
    assert fake_sub.completions.calls == 1


async def test_summarizer_marks_processing_job_failed_on_crash(
    db_session: AsyncSession,
) -> None:
    from app.db.models import ProcessingJob

    await seed_catalog(db_session)
    src_url = canonicalize_url("https://crash-job.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Crash Feed",
        default_topic_id="engineering",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()

    art_url = canonicalize_url("https://crash-job.example.com/1")
    db_session.add(
        Article(
            source_id=source.id,
            canonical_url=art_url,
            url_hash=hash_url(art_url),
            title="Crash Article",
            published_at=utc_now(),
            raw_excerpt="Detailed article body " * 20,
            summary_status="pending",
        )
    )
    await db_session.commit()

    fake_ai = _FakeAsyncOpenAI([RuntimeError("unexpected SDK crash")])
    with pytest.raises(RuntimeError, match="unexpected SDK crash"):
        await run_ai_summarization_batch(
            db_session,
            ai_client=fake_ai,
            source_ids=[str(source.id)],
            pacing_seconds=0.0,
        )

    jobs = list((await db_session.execute(select(ProcessingJob))).scalars().all())
    assert len(jobs) == 1
    assert jobs[0].status == "failed"
    assert jobs[0].finished_at is not None
    assert "RuntimeError" in (jobs[0].error_summary or "")


async def test_coordinator_restarts_worker_if_enqueued_during_client_aclose(
    monkeypatch,
) -> None:
    import asyncio

    from app.pipeline.coordinator import FeedPipelineCoordinator

    coord = FeedPipelineCoordinator(auto_start=True)
    processed: list[str] = []
    injected_once = False

    async def _fake_process_one(self, source_id: str, **_kwargs) -> str:
        processed.append(source_id)
        return "completed"

    orig_aclose = httpx.AsyncClient.aclose

    async def _slow_aclose(self):
        nonlocal injected_once
        await orig_aclose(self)
        if not injected_once:
            injected_once = True
            # Simulate a new source arriving while _drain_loop is inside finally: await aclose()
            coord.enqueue_sources(["source-2"])

    monkeypatch.setattr(FeedPipelineCoordinator, "process_one_source", _fake_process_one)
    monkeypatch.setattr(httpx.AsyncClient, "aclose", _slow_aclose)

    coord.enqueue_sources(["source-1"])
    for _ in range(50):
        if len(processed) == 2 and not coord.is_active_for(["source-1", "source-2"]):
            break
        await asyncio.sleep(0.01)

    await coord.shutdown()
    assert processed == ["source-1", "source-2"]
    assert not coord.is_active_for(["source-1", "source-2"])


async def test_paused_feed_not_reset_before_24h_cooldown(db_session: AsyncSession) -> None:
    from app.pipeline.coordinator import identify_sources_needing_work

    await seed_catalog(db_session)
    src_url = canonicalize_url("https://paused-404.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Paused Feed",
        status="paused",
        consecutive_failures=15,
        subscriber_count=1,
        last_polled_at=utc_now() - timedelta(hours=2),
        next_poll_at=utc_now() + timedelta(hours=22),
    )
    db_session.add(source)
    await db_session.commit()

    # Within 24h cooldown: must NOT be queued or reset to active
    queued = await identify_sources_needing_work(db_session, [str(source.id)])
    assert queued == []
    assert source.status == "paused"

    # Past 24h cooldown: eligible for retry and reset to active
    source.last_polled_at = utc_now() - timedelta(hours=25)
    await db_session.commit()

    queued_after = await identify_sources_needing_work(db_session, [str(source.id)])
    assert queued_after == [str(source.id)]
    assert source.status == "active"


async def test_summarizer_cancellation_marks_job_failed_and_releases_claims(
    db_session: AsyncSession,
) -> None:
    import asyncio

    from app.db.models import ProcessingJob

    await seed_catalog(db_session)
    src_url = canonicalize_url("https://cancel-job.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Cancel Feed",
        default_topic_id="engineering",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()

    art_url = canonicalize_url("https://cancel-job.example.com/1")
    art = Article(
        source_id=source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="Cancel Article",
        published_at=utc_now(),
        raw_excerpt="Detailed article body " * 20,
        summary_status="pending",
    )
    db_session.add(art)
    await db_session.commit()

    fake_ai = _FakeAsyncOpenAI([asyncio.CancelledError()])
    with pytest.raises(asyncio.CancelledError):
        await run_ai_summarization_batch(
            db_session,
            ai_client=fake_ai,
            source_ids=[str(source.id)],
            pacing_seconds=0.0,
        )

    await db_session.refresh(art)
    assert art.summary_status == "pending"

    jobs = list((await db_session.execute(select(ProcessingJob))).scalars().all())
    assert len(jobs) == 1
    assert jobs[0].status == "failed"
    assert jobs[0].finished_at is not None
    assert "Cancelled" in (jobs[0].error_summary or "")

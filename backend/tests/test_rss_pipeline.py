from datetime import timedelta
from email.utils import format_datetime

import httpx
import pytest
import respx
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.url_safety import canonicalize_url, hash_url, validate_external_url
from app.db.base import utc_now
from app.db.models import Article, ProcessingJob, RssSource
from app.pipeline import runner as runner_module


def _build_rss(items: list[tuple[str, str, str, str]]) -> bytes:
    """Build a minimal valid RSS 2.0 feed from `(guid, title, link, description)` tuples."""
    pub = format_datetime(utc_now())
    item_xml = []
    for guid, title, link, desc in items:
        item_xml.append(
            f"""
            <item>
              <guid>{guid}</guid>
              <title>{title}</title>
              <link>{link}</link>
              <pubDate>{pub}</pubDate>
              <description>{desc}</description>
            </item>
            """
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        "<rss version='2.0'><channel><title>Test Feed</title>"
        + "".join(item_xml)
        + "</channel></rss>"
    ).encode("utf-8")


@pytest.fixture
def disable_dns_checks(monkeypatch):
    orig = validate_external_url
    monkeypatch.setattr(
        "app.core.url_safety.validate_external_url",
        lambda url, check_dns=True: orig(url, check_dns=False),
    )


async def _create_due_source(
    db: AsyncSession,
    *,
    url: str,
    title: str = "Test Feed",
    subscribers: int = 1,
) -> RssSource:
    canon = canonicalize_url(url)
    source = RssSource(
        canonical_url=canon,
        url_hash=hash_url(canon),
        title=title,
        subscriber_count=subscribers,
        next_poll_at=utc_now() - timedelta(minutes=5),
    )
    db.add(source)
    await db.commit()
    await db.refresh(source)
    return source


async def test_internal_endpoint_requires_valid_cron_secret(client: AsyncClient) -> None:
    resp_missing = await client.post("/internal/jobs/process-feeds")
    assert resp_missing.status_code == 403
    assert resp_missing.json()["error"]["code"] == "FORBIDDEN"

    resp_wrong = await client.post(
        "/internal/jobs/process-feeds",
        headers={"X-Cron-Secret": "wrong-secret"},
    )
    assert resp_wrong.status_code == 403


@respx.mock
async def test_poll_inserts_deduplicates_enriches_and_respects_304(
    client: AsyncClient,
    db_session: AsyncSession,
    disable_dns_checks,
) -> None:
    feed_url = "https://news.example.com/rss.xml"
    source = await _create_due_source(db_session, url=feed_url, title="Example News")
    # Inactive feed (0 subscribers) must not be polled
    await _create_due_source(
        db_session, url="https://unused.example.com/rss.xml", title="Unused", subscribers=0
    )

    long_body = "Detailed engineering architecture analysis. " * 12
    rss_xml = _build_rss(
        [
            ("guid-1", "Long Post", "https://news.example.com/p/1?utm_source=rss", long_body),
            ("guid-2", "Short Teaser", "https://news.example.com/p/2", "Short teaser."),
        ]
    )

    respx.get(feed_url).mock(
        return_value=httpx.Response(
            200,
            content=rss_xml,
            headers={"ETag": '"v1"', "Last-Modified": "Wed, 02 Dec 2026 07:00:00 GMT"},
        )
    )
    article_html = (
        "<html><body><article><h1>Short Teaser</h1>"
        + ("<p>Full extracted paragraph explaining database internals.</p>" * 15)
        + "</article></body></html>"
    ).encode("utf-8")
    respx.get("https://news.example.com/p/2").mock(
        return_value=httpx.Response(200, content=article_html)
    )

    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "completed"
    assert body["feeds_processed"] == 1
    assert body["articles_inserted"] == 2

    articles = list((await db_session.execute(select(Article))).scalars().all())
    assert len(articles) == 2
    by_guid = {a.external_guid: a for a in articles}
    assert by_guid["guid-1"].canonical_url == "https://news.example.com/p/1"
    assert by_guid["guid-2"].raw_excerpt is not None
    assert "database internals" in by_guid["guid-2"].raw_excerpt
    assert len(by_guid["guid-2"].raw_excerpt) <= 1500

    await db_session.refresh(source)
    assert source.etag == '"v1"'
    assert source.last_modified == "Wed, 02 Dec 2026 07:00:00 GMT"

    # Re-poll same feed with mutated URLs/UTM params -> zero duplicates
    source.next_poll_at = utc_now() - timedelta(minutes=1)
    await db_session.commit()

    dup_rss = _build_rss(
        [
            ("guid-1", "Long Post", "https://news.example.com/p/1?utm_medium=social", long_body),
            ("guid-2", "Short Teaser", "https://news.example.com/p/2-renamed", "Short teaser."),
        ]
    )
    respx.get(feed_url).mock(return_value=httpx.Response(200, content=dup_rss))

    resp2 = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp2.status_code == 200
    assert resp2.json()["articles_inserted"] == 0

    # Re-poll returning 304 Not Modified sends conditional headers & backs off interval
    source.next_poll_at = utc_now() - timedelta(minutes=1)
    await db_session.commit()
    prev_interval = source.poll_interval_minutes

    route_304 = respx.get(feed_url).mock(return_value=httpx.Response(304))
    resp3 = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp3.status_code == 200
    assert route_304.calls.last.request.headers["If-None-Match"] == '"v1"'

    await db_session.refresh(source)
    assert source.poll_interval_minutes > prev_interval

    jobs = list((await db_session.execute(select(ProcessingJob))).scalars().all())
    assert len(jobs) == 3


@respx.mock
async def test_failing_feed_backs_off_without_blocking_healthy_feed(
    client: AsyncClient,
    db_session: AsyncSession,
    disable_dns_checks,
) -> None:
    bad_url = "https://broken.example.com/rss.xml"
    good_url = "https://healthy.example.com/rss.xml"

    bad_source = await _create_due_source(db_session, url=bad_url, title="Broken Feed")
    bad_source.consecutive_failures = 4  # Next failure hits DEGRADED_FAILURE_THRESHOLD (5)
    good_source = await _create_due_source(db_session, url=good_url, title="Healthy Feed")
    await db_session.commit()

    respx.get(bad_url).mock(return_value=httpx.Response(503))
    respx.get(good_url).mock(
        return_value=httpx.Response(
            200,
            content=_build_rss(
                [("ok-1", "Healthy Item", "https://healthy.example.com/1", "A" * 350)]
            ),
        )
    )

    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    assert resp.json()["status"] == "partial"
    assert resp.json()["feeds_processed"] == 2
    assert resp.json()["articles_inserted"] == 1

    await db_session.refresh(bad_source)
    await db_session.refresh(good_source)
    assert bad_source.consecutive_failures == 5
    assert bad_source.status == "degraded"
    assert good_source.status == "active"


async def test_overlapping_pipeline_run_is_skipped(client: AsyncClient) -> None:
    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    async with runner_module._IN_PROCESS_LOCK:
        resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    assert resp.json() == {"status": "skipped", "reason": "already_running"}


@respx.mock
async def test_cross_feed_duplicate_url_does_not_crash_poll_batch(
    client: AsyncClient,
    db_session: AsyncSession,
    disable_dns_checks,
) -> None:
    feed_a = "https://syndicate-a.example.com/rss.xml"
    feed_b = "https://syndicate-b.example.com/rss.xml"
    await _create_due_source(db_session, url=feed_a, title="Feed A")
    await _create_due_source(db_session, url=feed_b, title="Feed B")

    shared_article_url = "https://origin.example.com/shared-story"
    rss_a = _build_rss([("a-1", "Shared Story", shared_article_url, "Body " * 80)])
    rss_b = _build_rss([("b-1", "Shared Story", shared_article_url, "Body " * 80)])

    respx.get(feed_a).mock(return_value=httpx.Response(200, content=rss_a))
    respx.get(feed_b).mock(return_value=httpx.Response(200, content=rss_b))

    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "completed"
    assert body["feeds_processed"] == 2
    assert body["articles_inserted"] == 1

    articles = list((await db_session.execute(select(Article))).scalars().all())
    assert len(articles) == 1


async def test_safe_fetch_bytes_applies_timeout_on_shared_client(disable_dns_checks) -> None:
    from contextlib import asynccontextmanager

    from app.core.url_safety import safe_fetch_bytes

    observed_timeouts: list[httpx.Timeout | None] = []

    class _FakeResponse:
        status_code = 200
        headers = {"content-type": "application/xml"}

        async def aiter_bytes(self):
            yield b"<rss />"

    class _SpyClient:
        @asynccontextmanager
        async def stream(self, method: str, url: str, *, headers=None, timeout=None):
            observed_timeouts.append(timeout)
            yield _FakeResponse()

    res = await safe_fetch_bytes(
        "https://timeout-check.example.com/rss.xml",
        client=_SpyClient(),  # type: ignore[arg-type]
        timeout_seconds=15.0,
    )
    assert res.status_code == 200
    assert len(observed_timeouts) == 1
    assert isinstance(observed_timeouts[0], httpx.Timeout)
    assert observed_timeouts[0].read == 15.0


@respx.mock
async def test_persist_failure_on_one_feed_does_not_expire_remaining_feeds_or_job(
    client: AsyncClient,
    db_session: AsyncSession,
    disable_dns_checks,
    monkeypatch,
) -> None:
    feed_bad = "https://boom-persist.example.com/rss.xml"
    feed_ok = "https://ok-persist.example.com/rss.xml"
    bad_src = await _create_due_source(db_session, url=feed_bad, title="Boom Feed")
    await _create_due_source(db_session, url=feed_ok, title="OK Feed")

    respx.get(feed_bad).mock(
        return_value=httpx.Response(
            200,
            content=_build_rss(
                [("b1", "Bad Item", "https://boom-persist.example.com/1", "X" * 350)]
            ),
        )
    )
    respx.get(feed_ok).mock(
        return_value=httpx.Response(
            200,
            content=_build_rss([("o1", "OK Item", "https://ok-persist.example.com/1", "Y" * 350)]),
        )
    )

    orig_persist = runner_module._persist_fetched_payload

    async def _flaky_persist(db, payload, *, client):
        if str(payload.source.id) == str(bad_src.id):
            raise RuntimeError("simulated persist error")
        return await orig_persist(db, payload, client=client)

    monkeypatch.setattr(runner_module, "_persist_fetched_payload", _flaky_persist)

    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "partial"
    assert body["feeds_processed"] == 2
    assert body["articles_inserted"] == 1

    jobs = list((await db_session.execute(select(ProcessingJob))).scalars().all())
    assert len(jobs) == 1
    assert jobs[0].status == "partial"
    assert jobs[0].finished_at is not None


async def test_parser_drops_non_http_entry_links() -> None:
    from app.pipeline.parser import parse_feed_entries

    rss = _build_rss(
        [
            ("bad-js", "XSS Link", "javascript:alert(1)", "Body"),
            ("bad-file", "Local File", "file:///etc/passwd", "Body"),
            ("good-1", "Safe Post", "https://safe.example.com/post-1", "Body"),
        ]
    )
    entries = await parse_feed_entries(rss, "https://safe.example.com/rss.xml")
    assert [e.external_guid for e in entries] == ["good-1"]
    assert entries[0].url == "https://safe.example.com/post-1"


async def test_cron_pipeline_lock_skips_overlapping_trigger(client: AsyncClient) -> None:
    from app.api import internal as internal_module

    cron_headers = {"X-Cron-Secret": get_settings().cron_secret}
    async with internal_module._CRON_PIPELINE_LOCK:
        resp = await client.post("/internal/jobs/process-feeds?wait=true", headers=cron_headers)
    assert resp.status_code == 200
    assert resp.json() == {"status": "skipped", "reason": "already_running"}

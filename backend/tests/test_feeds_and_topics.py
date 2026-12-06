from uuid import uuid4

import httpx
import pytest
import respx
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.feeds import (
    MAX_CUSTOM_FEEDS_PER_USER,
    custom_feed_rate_limiter,
    opml_import_rate_limiter,
)
from app.api.v1.sync import resolve_feed_icon_url
from app.core.url_safety import canonicalize_url, hash_url, sanitize_http_url, validate_external_url
from app.db.models import RssSource, Topic, UserSubscription
from app.db.seed import SeedFeed, SeedTopic, seed_catalog

_SAMPLE_RSS = b"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Example Tech Blog</title>
    <link>https://example.com</link>
    <description>Engineering articles</description>
    <item>
      <title>First Post</title>
      <link>https://example.com/posts/1</link>
      <guid>post-1</guid>
      <description>Detailed post body.</description>
    </item>
  </channel>
</rss>
"""

_SAMPLE_HTML_WITH_ALTERNATE = b"""<!doctype html>
<html>
  <head>
    <title>Example Site</title>
    <link rel="alternate" type="application/rss+xml" title="RSS" href="/feed.xml" />
  </head>
  <body>Hello</body>
</html>
"""


@pytest.fixture(autouse=True)
def _reset_rate_limiter():
    custom_feed_rate_limiter.clear()
    opml_import_rate_limiter.clear()
    yield
    custom_feed_rate_limiter.clear()
    opml_import_rate_limiter.clear()


async def test_seed_catalog_is_idempotent(db_session: AsyncSession) -> None:
    t1, f1 = await seed_catalog(db_session)
    t2, f2 = await seed_catalog(db_session)

    assert t1 == 16
    assert t2 == 16
    assert f1 == f2
    assert f1 >= 80

    topics = (await db_session.execute(select(Topic))).scalars().all()
    sources = (await db_session.execute(select(RssSource))).scalars().all()
    assert len(topics) == 16
    assert len(sources) == f1

    topic_ids = {t.id for t in topics}
    assert all(s.default_topic_id in topic_ids for s in sources)


async def test_seed_catalog_rejects_duplicate_topic_ids(db_session: AsyncSession) -> None:
    dup_catalog = (
        SeedTopic(
            id="dup-topic",
            label="Dup 1",
            icon="sparkles",
            relevance_hint="Hint",
            feeds=(SeedFeed("Feed 1", "https://example.com/rss"),),
        ),
        SeedTopic(
            id="dup-topic",
            label="Dup 2",
            icon="sparkles",
            relevance_hint="Hint",
            feeds=(),
        ),
    )
    with pytest.raises(ValueError, match="Duplicate topic id"):
        await seed_catalog(db_session, topics_catalog=dup_catalog)


async def test_topics_and_auto_subscribe_defaults(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    list_resp = await client.get("/api/v1/topics", headers=headers)
    assert list_resp.status_code == 200
    topics = list_resp.json()
    assert len(topics) == 16
    assert topics[0]["id"] == "ai"
    assert topics[0]["feed_count"] >= 4

    put_resp = await client.put(
        "/api/v1/me/topics",
        headers=headers,
        json={"topic_ids": ["ai", "security"], "auto_subscribe_defaults": True},
    )
    assert put_resp.status_code == 200
    assert put_resp.json()["selected_topics"] == ["ai", "security"]
    assert put_resp.json()["added_subscriptions"] == 8  # 4 defaults for ai + 4 for security

    # GET /api/v1/me reflects real selected_topics & subscription_count
    me_resp = await client.get("/api/v1/me", headers=headers)
    assert me_resp.status_code == 200
    assert me_resp.json()["selected_topics"] == ["ai", "security"]
    assert me_resp.json()["subscription_count"] == 8

    # Reject unknown topic IDs
    bad_resp = await client.put(
        "/api/v1/me/topics",
        headers=headers,
        json={"topic_ids": ["nonexistent-topic"]},
    )
    assert bad_resp.status_code == 400
    assert bad_resp.json()["error"]["code"] == "INVALID_TOPIC"


async def test_catalog_and_subscription_lifecycle(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    cat_resp = await client.get(
        "/api/v1/feeds/catalog?topic_id=engineering&q=cloudflare", headers=headers
    )
    assert cat_resp.status_code == 200
    items = cat_resp.json()
    assert len(items) == 1
    source_id = items[0]["id"]

    # Subscribe
    sub_resp = await client.post(
        "/api/v1/subscriptions", headers=headers, json={"source_id": source_id}
    )
    assert sub_resp.status_code == 201
    sub_id = sub_resp.json()["subscription_id"]

    # Duplicate subscribe returns 409
    dup_resp = await client.post(
        "/api/v1/subscriptions", headers=headers, json={"source_id": source_id}
    )
    assert dup_resp.status_code == 409
    assert dup_resp.json()["error"]["code"] == "ALREADY_SUBSCRIBED"

    # Disable decrements subscriber_count
    patch_resp = await client.patch(
        f"/api/v1/subscriptions/{sub_id}",
        headers=headers,
        json={"is_enabled": False, "custom_name": "CF Eng"},
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["custom_name"] == "CF Eng"
    assert patch_resp.json()["is_enabled"] is False

    src = (
        await db_session.execute(select(RssSource).where(RssSource.id == source_id))
    ).scalar_one()
    assert src.subscriber_count == 0

    # Soft delete + re-subscribe restores row and increments subscriber_count
    del_resp = await client.delete(f"/api/v1/subscriptions/{sub_id}", headers=headers)
    assert del_resp.status_code == 200

    resub_resp = await client.post(
        "/api/v1/subscriptions", headers=headers, json={"source_id": source_id}
    )
    assert resub_resp.status_code == 201
    assert resub_resp.json()["subscription_id"] == sub_id

    await db_session.refresh(src)
    assert src.subscriber_count == 1


def test_url_safety_blocks_ssrf_and_canonicalizes() -> None:
    for bad in (
        "http://127.0.0.1/rss",
        "http://localhost:8000/feed",
        "http://169.254.169.254/latest/meta-data/",
        "http://user:pass@example.com/feed.xml",
        "ftp://example.com/feed.xml",
        "http://service.internal/rss",
    ):
        with pytest.raises(ValueError):
            validate_external_url(bad, check_dns=False)

    assert (
        canonicalize_url("HTTPS://Example.COM:443/feed/?utm_source=x&b=2&a=1#frag")
        == "https://example.com/feed?a=1&b=2"
    )


@respx.mock
async def test_custom_feed_validation_discovery_dedup_and_ssrf_redirect(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
    monkeypatch,
) -> None:
    # Skip live DNS in offline unit tests
    orig_validate = validate_external_url
    monkeypatch.setattr(
        "app.core.url_safety.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )
    monkeypatch.setattr(
        "app.services.feed_validator.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )

    user1_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}
    user2_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    # 1. HTML alternate link auto-discovery
    respx.get("https://example.com/").mock(
        return_value=httpx.Response(
            200, content=_SAMPLE_HTML_WITH_ALTERNATE, headers={"content-type": "text/html"}
        )
    )
    respx.get("https://example.com/feed.xml").mock(
        return_value=httpx.Response(
            200, content=_SAMPLE_RSS, headers={"content-type": "application/rss+xml"}
        )
    )

    resp1 = await client.post(
        "/api/v1/feeds/custom",
        headers=user1_headers,
        json={"url": "https://example.com/"},
    )
    assert resp1.status_code == 201
    source_id = resp1.json()["source"]["id"]
    assert resp1.json()["source"]["canonical_url"] == "https://example.com/feed.xml"

    # 2. Second user adding the same feed reuses canonical RssSource
    resp2 = await client.post(
        "/api/v1/feeds/custom",
        headers=user2_headers,
        json={"url": "https://example.com/feed.xml?utm_source=share"},
    )
    assert resp2.status_code == 201
    assert resp2.json()["source"]["id"] == source_id

    src = (
        await db_session.execute(select(RssSource).where(RssSource.id == source_id))
    ).scalar_one()
    assert src.subscriber_count == 2

    # 3. Redirect to internal metadata IP is blocked
    respx.get("https://evil-redirect.example/rss").mock(
        return_value=httpx.Response(
            302, headers={"location": "http://169.254.169.254/latest/meta-data/"}
        )
    )
    ssrf_resp = await client.post(
        "/api/v1/feeds/custom",
        headers=user1_headers,
        json={"url": "https://evil-redirect.example/rss"},
    )
    assert ssrf_resp.status_code == 400
    assert ssrf_resp.json()["error"]["code"] == "INVALID_RSS_URL"


@respx.mock
async def test_opml_import_and_export_roundtrip(
    client: AsyncClient,
    mock_jwks,
    monkeypatch,
) -> None:
    orig_validate = validate_external_url
    monkeypatch.setattr(
        "app.core.url_safety.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )
    monkeypatch.setattr(
        "app.services.feed_validator.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )

    respx.get("https://blog.example.org/rss.xml").mock(
        return_value=httpx.Response(
            200, content=_SAMPLE_RSS, headers={"content-type": "application/rss+xml"}
        )
    )

    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}
    opml = """<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0">
      <body>
        <outline type="rss" text="My Blog" xmlUrl="https://blog.example.org/rss.xml" />
        <outline type="rss" text="Bad Local" xmlUrl="http://127.0.0.1/secret" />
      </body>
    </opml>
    """

    imp_resp = await client.post(
        "/api/v1/subscriptions/import-opml",
        headers=headers,
        json={"opml_xml": opml},
    )
    assert imp_resp.status_code == 200
    assert imp_resp.json() == {
        "added": 1,
        "skipped": 0,
        "invalid": ["http://127.0.0.1/secret"],
    }

    exp_resp = await client.get("/api/v1/subscriptions/export-opml", headers=headers)
    assert exp_resp.status_code == 200
    assert "application/xml" in exp_resp.headers["content-type"]
    assert "https://blog.example.org/rss.xml" in exp_resp.text
    assert "My Blog" in exp_resp.text


@respx.mock
async def test_opml_import_rate_limit_custom_quota_and_long_title(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
    monkeypatch,
) -> None:
    orig_validate = validate_external_url
    monkeypatch.setattr(
        "app.core.url_safety.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )
    monkeypatch.setattr(
        "app.services.feed_validator.validate_external_url",
        lambda url, check_dns=True: orig_validate(url, check_dns=False),
    )

    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    # Pre-seed 9 custom subscriptions for user + 1 existing non-curated source owned by another user
    for idx in range(MAX_CUSTOM_FEEDS_PER_USER - 1):
        u = canonicalize_url(f"https://custom-{idx}.example.org/rss.xml")
        src = RssSource(
            canonical_url=u,
            url_hash=hash_url(u),
            title=f"Custom {idx}",
            is_curated=False,
            subscriber_count=1,
        )
        db_session.add(src)
        await db_session.flush()
        db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=True))

    shared_custom_url = "https://shared-custom.example.org/rss.xml"
    shared_src = RssSource(
        canonical_url=canonicalize_url(shared_custom_url),
        url_hash=hash_url(canonicalize_url(shared_custom_url)),
        title="Shared Custom",
        is_curated=False,
        subscriber_count=1,
    )
    db_session.add(shared_src)
    await db_session.commit()

    extra_custom_url = "https://extra-custom.example.org/rss.xml"
    for url in (shared_custom_url, extra_custom_url):
        respx.get(url).mock(
            return_value=httpx.Response(
                200, content=_SAMPLE_RSS, headers={"content-type": "application/rss+xml"}
            )
        )

    long_title = "T" * 240
    opml = f"""<?xml version="1.0" encoding="UTF-8"?>
    <opml version="2.0">
      <body>
        <outline type="rss" text="{long_title}" xmlUrl="{shared_custom_url}" />
        <outline type="rss" text="Over Quota" xmlUrl="{extra_custom_url}" />
      </body>
    </opml>
    """

    # 1st import: existing non-curated source uses the 10th custom slot; 2nd is skipped by cap
    r1 = await client.post(
        "/api/v1/subscriptions/import-opml", headers=headers, json={"opml_xml": opml}
    )
    assert r1.status_code == 200
    assert r1.json() == {"added": 1, "skipped": 1, "invalid": []}

    # Title was safely truncated to 160 chars
    sub = (
        await db_session.execute(
            select(UserSubscription).where(
                UserSubscription.user_id == user_id,
                UserSubscription.source_id == shared_src.id,
            )
        )
    ).scalar_one()
    assert sub.custom_name is not None
    assert len(sub.custom_name) == 160

    # 2nd and 3rd imports allowed; 4th hits rate limit (429)
    for _ in range(2):
        r = await client.post(
            "/api/v1/subscriptions/import-opml", headers=headers, json={"opml_xml": opml}
        )
        assert r.status_code == 200
    r4 = await client.post(
        "/api/v1/subscriptions/import-opml", headers=headers, json={"opml_xml": opml}
    )
    assert r4.status_code == 429
    assert r4.json()["error"]["code"] == "RATE_LIMITED"


async def test_malformed_uuids_rejected_cleanly(
    client: AsyncClient,
    mock_jwks,
) -> None:
    import base64
    import json

    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    r_sub = await client.post(
        "/api/v1/subscriptions", headers=headers, json={"source_id": "not-a-uuid"}
    )
    assert r_sub.status_code == 422

    r_patch = await client.patch(
        "/api/v1/subscriptions/not-a-uuid", headers=headers, json={"is_enabled": False}
    )
    assert r_patch.status_code == 422

    r_del = await client.delete("/api/v1/subscriptions/not-a-uuid", headers=headers)
    assert r_del.status_code == 422

    r_art_list = await client.get("/api/v1/articles?source_id=not-a-uuid", headers=headers)
    assert r_art_list.status_code == 422

    r_art_detail = await client.get("/api/v1/articles/not-a-uuid", headers=headers)
    assert r_art_detail.status_code == 422

    r_states = await client.post(
        "/api/v1/article-states/batch",
        headers=headers,
        json={"updates": [{"article_id": "not-a-uuid", "is_read": True}]},
    )
    assert r_states.status_code == 422

    bad_cursor = base64.urlsafe_b64encode(
        json.dumps({"ts": "2026-12-05T00:00:00+00:00", "id": "not-a-uuid"}).encode("utf-8")
    ).decode("ascii")
    r_cursor = await client.get(f"/api/v1/articles?cursor={bad_cursor}", headers=headers)
    assert r_cursor.status_code == 400
    assert r_cursor.json()["error"]["code"] == "INVALID_CURSOR"


def test_url_sanitization_blocks_non_http_and_data_schemes() -> None:
    assert sanitize_http_url("javascript:alert(1)") is None
    assert sanitize_http_url("data:image/svg+xml;base64,PHN2Zz4=") is None
    assert (
        sanitize_http_url("/favicon.ico", base_url="https://example.com/blog")
        == "https://example.com/favicon.ico"
    )
    # data: and javascript: icon URLs fall back to Google Favicon URL
    fallback = resolve_feed_icon_url(
        "data:image/png;base64,AAAA",
        "https://example.com",
        "https://example.com/rss",
    )
    assert fallback == "https://www.google.com/s2/favicons?domain=example.com&sz=64"
    assert (
        resolve_feed_icon_url("javascript:alert(1)", None, "https://example.com/rss")
        == "https://www.google.com/s2/favicons?domain=example.com&sz=64"
    )


async def test_replace_my_topics_respects_disabled_subscriptions_in_cap(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    # Pre-seed 49 disabled non-deleted subscriptions (1 slot remaining out of 50)
    for idx in range(49):
        u = canonicalize_url(f"https://disabled-{idx}.example.org/rss.xml")
        src = RssSource(
            canonical_url=u,
            url_hash=hash_url(u),
            title=f"Disabled {idx}",
            is_curated=False,
            subscriber_count=0,
        )
        db_session.add(src)
        await db_session.flush()
        db_session.add(UserSubscription(user_id=user_id, source_id=src.id, is_enabled=False))
    await db_session.commit()

    # Selecting "ai" (4 default feeds) must only add 1 subscription, keeping total <= 50
    resp = await client.put(
        "/api/v1/me/topics",
        headers=headers,
        json={"topic_ids": ["ai"], "auto_subscribe_defaults": True},
    )
    assert resp.status_code == 200
    assert resp.json()["added_subscriptions"] == 1


async def test_catalog_search_escapes_ilike_wildcards(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    resp = await client.get("/api/v1/feeds/catalog", params={"q": "%"}, headers=headers)
    assert resp.status_code == 200
    assert resp.json() == []


async def test_subscribe_catalog_rejects_non_curated_custom_source(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}
    u = canonicalize_url("https://private-custom.example.org/secret-token-feed.xml")
    custom_src = RssSource(
        canonical_url=u,
        url_hash=hash_url(u),
        title="Private Custom Feed",
        is_curated=False,
        subscriber_count=1,
    )
    db_session.add(custom_src)
    await db_session.commit()

    resp = await client.post(
        "/api/v1/subscriptions",
        headers=headers,
        json={"source_id": str(custom_src.id)},
    )
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "NOT_FOUND"


def test_url_safety_fails_closed_on_dns_gaierror(monkeypatch) -> None:
    import socket

    def _boom(*_args, **_kwargs):
        raise socket.gaierror("Name or service not known")

    monkeypatch.setattr(socket, "getaddrinfo", _boom)
    with pytest.raises(ValueError, match="could not be resolved"):
        validate_external_url("https://unresolvable.example.invalid/rss.xml", check_dns=True)


async def test_safe_network_backend_blocks_dns_rebinding_to_private_ip(monkeypatch) -> None:
    import socket

    import httpcore

    from app.core.url_safety import _SafeAsyncNetworkBackend

    def _rebind_to_loopback(*_args, **_kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80))]

    monkeypatch.setattr(socket, "getaddrinfo", _rebind_to_loopback)
    backend = _SafeAsyncNetworkBackend()
    with pytest.raises(httpcore.ConnectError, match="disallowed internal IP"):
        await backend.connect_tcp("rebind.example.com", 80)


def test_build_engine_enables_pool_pre_ping_for_postgres() -> None:
    from app.db.session import build_engine

    pg_engine = build_engine("postgresql+asyncpg://user:pass@localhost:5432/feedme")
    try:
        assert pg_engine.pool._pre_ping is True
    finally:
        pg_engine.sync_engine.dispose()


def test_coordinator_enforces_per_source_ondemand_cooldown() -> None:
    from app.pipeline.coordinator import FeedPipelineCoordinator

    coord = FeedPipelineCoordinator(auto_start=False)
    sid = str(uuid4())

    # Allowed twice within cooldown window
    assert coord.enqueue_sources([sid]) == 1
    coord._queued_or_active.discard(sid)
    assert coord.enqueue_sources([sid]) == 1
    coord._queued_or_active.discard(sid)
    # 3rd rapid re-enqueue is suppressed by per-source cooldown
    assert coord.enqueue_sources([sid]) == 0


async def test_opml_import_rejects_dtd_and_skips_network_for_known_sources(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    dtd_opml = (
        '<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY x "boom">]>'
        '<opml version="2.0"><body></body></opml>'
    )
    bad = await client.post(
        "/api/v1/subscriptions/import-opml",
        headers=headers,
        json={"opml_xml": dtd_opml},
    )
    assert bad.status_code == 400
    assert bad.json()["error"]["code"] == "INVALID_OPML"

    # Importing a curated feed already in DB succeeds without any outbound HTTP mock
    curated = (
        await db_session.execute(select(RssSource).where(RssSource.is_curated.is_(True)).limit(1))
    ).scalar_one()
    known_opml = (
        '<?xml version="1.0" encoding="UTF-8"?><opml version="2.0"><body>'
        f'<outline type="rss" text="Known" xmlUrl="{curated.canonical_url}" />'
        "</body></opml>"
    )
    ok = await client.post(
        "/api/v1/subscriptions/import-opml",
        headers=headers,
        json={"opml_xml": known_opml},
    )
    assert ok.status_code == 200
    assert ok.json() == {"added": 1, "skipped": 0, "invalid": []}


async def test_subscription_patch_and_delete_block_cross_user_access(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    await seed_catalog(db_session)
    u1_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}
    u2_headers = {"Authorization": f"Bearer {mock_jwks(user_id=str(uuid4()))}"}

    curated = (
        await db_session.execute(select(RssSource).where(RssSource.is_curated.is_(True)).limit(1))
    ).scalar_one()
    sub = await client.post(
        "/api/v1/subscriptions",
        headers=u1_headers,
        json={"source_id": str(curated.id)},
    )
    assert sub.status_code == 201
    sub_id = sub.json()["subscription_id"]

    # User 2 cannot patch or delete User 1's subscription
    p = await client.patch(
        f"/api/v1/subscriptions/{sub_id}",
        headers=u2_headers,
        json={"is_enabled": False},
    )
    assert p.status_code == 404
    d = await client.delete(f"/api/v1/subscriptions/{sub_id}", headers=u2_headers)
    assert d.status_code == 404

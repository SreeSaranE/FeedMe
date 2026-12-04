from uuid import uuid4

import httpx
import pytest
import respx
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.feeds import custom_feed_rate_limiter
from app.core.url_safety import canonicalize_url, validate_external_url
from app.db.models import RssSource, Topic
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
    yield
    custom_feed_rate_limiter.clear()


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

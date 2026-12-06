from uuid import uuid4

import httpx
import respx
from cryptography.hazmat.primitives.asymmetric import rsa
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import auth as auth_module
from app.core.config import get_settings
from app.db.models import UserProfile


async def test_me_requires_bearer_token(client: AsyncClient) -> None:
    response = await client.get("/api/v1/me")
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHORIZED"


async def test_me_rejects_expired_and_tampered_tokens(
    client: AsyncClient,
    mock_jwks,
) -> None:
    expired = mock_jwks(exp_offset_seconds=-60)
    wrong_aud = mock_jwks(audience="anon")
    wrong_iss = mock_jwks(issuer="https://evil.example.com/auth/v1")
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    tampered = mock_jwks(signing_key=other_key)

    for bad_token in (expired, wrong_aud, wrong_iss, tampered, "not-a-jwt"):
        resp = await client.get("/api/v1/me", headers={"Authorization": f"Bearer {bad_token}"})
        assert resp.status_code == 401
        assert resp.json()["error"]["code"] == "UNAUTHORIZED"


async def test_get_me_auto_provisions_and_is_idempotent(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    user_id = str(uuid4())
    token = mock_jwks(user_id=user_id, email="Alice@Example.com", display_name="Alice")
    headers = {"Authorization": f"Bearer {token}"}

    first = await client.get("/api/v1/me", headers=headers)
    assert first.status_code == 200
    body = first.json()
    assert body["id"] == user_id
    assert body["email"] == "alice@example.com"
    assert body["display_name"] == "Alice"
    assert body["onboarding_completed"] is False
    assert body["auto_sync_on_start"] is True
    assert body["retention_days"] == 30
    assert body["selected_topics"] == []
    assert body["subscription_count"] == 0

    second = await client.get("/api/v1/me", headers=headers)
    assert second.status_code == 200
    assert second.json()["id"] == user_id

    rows = (await db_session.execute(select(UserProfile))).scalars().all()
    assert len(rows) == 1


async def test_patch_me_updates_preferences_and_validates_retention(
    client: AsyncClient,
    mock_jwks,
) -> None:
    token = mock_jwks(user_id=str(uuid4()))
    headers = {"Authorization": f"Bearer {token}"}

    bad_resp = await client.patch("/api/v1/me", headers=headers, json={"retention_days": 3})
    assert bad_resp.status_code == 422
    assert bad_resp.json()["error"]["code"] == "UNPROCESSABLE_ENTITY"

    ok_resp = await client.patch(
        "/api/v1/me",
        headers=headers,
        json={
            "display_name": "  Saran  ",
            "onboarding_completed": True,
            "auto_sync_on_start": False,
            "retention_days": 45,
        },
    )
    assert ok_resp.status_code == 200
    data = ok_resp.json()
    assert data["display_name"] == "Saran"
    assert data["onboarding_completed"] is True
    assert data["auto_sync_on_start"] is False
    assert data["retention_days"] == 45


@respx.mock
async def test_delete_me_removes_profile_and_calls_supabase_admin_api(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    settings = get_settings()
    user_id = str(uuid4())
    token = mock_jwks(user_id=user_id)
    headers = {"Authorization": f"Bearer {token}"}

    # Provision profile first
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    admin_route = respx.delete(f"{settings.supabase_url}/auth/v1/admin/users/{user_id}").mock(
        return_value=httpx.Response(200, json={})
    )

    resp = await client.delete("/api/v1/me", headers=headers)
    assert resp.status_code == 200
    assert resp.json() == {"status": "deleted"}
    assert admin_route.called
    assert (
        admin_route.calls.last.request.headers["Authorization"]
        == f"Bearer {settings.supabase_service_role_key}"
    )

    remaining = (
        await db_session.execute(select(UserProfile).where(UserProfile.id == user_id))
    ).scalar_one_or_none()
    assert remaining is None


@respx.mock
async def test_delete_me_rolls_back_db_if_supabase_admin_api_fails(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    settings = get_settings()
    user_id = str(uuid4())
    token = mock_jwks(user_id=user_id)
    headers = {"Authorization": f"Bearer {token}"}

    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    respx.delete(f"{settings.supabase_url}/auth/v1/admin/users/{user_id}").mock(
        return_value=httpx.Response(500, json={"msg": "internal error"})
    )

    resp = await client.delete("/api/v1/me", headers=headers)
    assert resp.status_code == 503
    assert resp.json()["error"]["code"] == "AUTH_PROVIDER_ERROR"

    # Profile must still exist because DB transaction rolled back
    still_there = (
        await db_session.execute(select(UserProfile).where(UserProfile.id == user_id))
    ).scalar_one_or_none()
    assert still_there is not None


@respx.mock
async def test_delete_me_cleans_up_orphaned_source_articles(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
) -> None:
    from app.core.url_safety import canonicalize_url, hash_url
    from app.db.base import utc_now
    from app.db.models import Article, RssSource, UserSubscription

    settings = get_settings()
    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src_url = canonicalize_url("https://orphan-on-delete.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Solo Feed",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()
    db_session.add(UserSubscription(user_id=user_id, source_id=source.id, is_enabled=True))

    art_url = canonicalize_url("https://orphan-on-delete.example.com/1")
    art = Article(
        source_id=source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="Orphan Candidate",
        published_at=utc_now(),
        summary_status="completed",
    )
    db_session.add(art)
    await db_session.commit()

    respx.delete(f"{settings.supabase_url}/auth/v1/admin/users/{user_id}").mock(
        return_value=httpx.Response(200, json={})
    )

    resp = await client.delete("/api/v1/me", headers=headers)
    assert resp.status_code == 200

    await db_session.refresh(source)
    assert source.subscriber_count == 0
    remaining_art = (
        await db_session.execute(select(Article).where(Article.id == art.id))
    ).scalar_one_or_none()
    assert remaining_art is None


async def test_delete_me_releases_db_transaction_before_supabase_call(
    client: AsyncClient,
    db_session: AsyncSession,
    mock_jwks,
    monkeypatch,
) -> None:
    """Ensure delete_me holds no DB transaction/locks during Supabase Admin API deletion."""
    from sqlalchemy import delete as sa_delete

    from app.api.v1 import me as me_module
    from app.core.url_safety import canonicalize_url, hash_url
    from app.db.base import utc_now
    from app.db.models import Article, RssSource, UserSubscription

    user_id = str(uuid4())
    headers = {"Authorization": f"Bearer {mock_jwks(user_id=user_id)}"}
    assert (await client.get("/api/v1/me", headers=headers)).status_code == 200

    src_url = canonicalize_url("https://cascade-check.example.com/rss")
    source = RssSource(
        canonical_url=src_url,
        url_hash=hash_url(src_url),
        title="Cascade Feed",
        subscriber_count=1,
    )
    db_session.add(source)
    await db_session.flush()
    db_session.add(UserSubscription(user_id=user_id, source_id=source.id, is_enabled=True))

    art_url = canonicalize_url("https://cascade-check.example.com/1")
    art = Article(
        source_id=source.id,
        canonical_url=art_url,
        url_hash=hash_url(art_url),
        title="Cascade Article",
        published_at=utc_now(),
        summary_status="completed",
    )
    db_session.add(art)
    await db_session.commit()

    observed_in_tx: list[bool] = []

    async def _fake_supabase_delete(uid: str) -> None:
        observed_in_tx.append(db_session.in_transaction())
        # Simulate Supabase auth.users ON DELETE CASCADE removing user_profiles directly
        await db_session.execute(sa_delete(UserProfile).where(UserProfile.id == uid))
        await db_session.commit()

    monkeypatch.setattr(me_module, "delete_supabase_auth_user", _fake_supabase_delete)

    resp = await client.delete("/api/v1/me", headers=headers)
    assert resp.status_code == 200
    assert observed_in_tx == [False]

    await db_session.refresh(source)
    assert source.subscriber_count == 0
    remaining_art = (
        await db_session.execute(select(Article).where(Article.id == art.id))
    ).scalar_one_or_none()
    assert remaining_art is None


async def test_jwks_connection_error_returns_503_not_401(
    client: AsyncClient,
    monkeypatch,
) -> None:
    from jwt import PyJWKClientConnectionError

    class _DownJWKClient:
        def get_signing_key_from_jwt(self, _token: str):
            raise PyJWKClientConnectionError("Connection timed out")

    monkeypatch.setattr(auth_module, "_get_jwk_client", lambda _url: _DownJWKClient())
    resp = await client.get("/api/v1/me", headers={"Authorization": "Bearer any.jwt.token"})
    assert resp.status_code == 503
    assert resp.json()["error"]["code"] == "AUTH_PROVIDER_UNAVAILABLE"


async def test_me_rejects_non_uuid_subject_claim(
    client: AsyncClient,
    mock_jwks,
) -> None:
    bad_sub_token = mock_jwks(user_id="not-a-valid-uuid")
    resp = await client.get("/api/v1/me", headers={"Authorization": f"Bearer {bad_sub_token}"})
    assert resp.status_code == 401
    assert resp.json()["error"]["code"] == "UNAUTHORIZED"

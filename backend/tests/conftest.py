import time
from collections.abc import AsyncGenerator
from types import SimpleNamespace
from uuid import uuid4

import jwt
import pytest
import pytest_asyncio
from cryptography.hazmat.primitives.asymmetric import rsa
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api import internal as internal_module
from app.api.v1 import feeds as feeds_module
from app.api.v1 import sync as sync_module
from app.core import auth as auth_module
from app.core.config import get_settings
from app.db.base import Base
from app.db.session import get_db
from app.main import create_app
from app.pipeline.coordinator import coordinator


@pytest.fixture(autouse=True)
def _reset_pipeline_coordinator():
    """Keep background coordinator deterministic and isolated across unit tests."""
    coordinator.reset(auto_start=False)
    sync_module.refresh_rate_limiter.clear()
    feeds_module.subscription_mutation_rate_limiter.clear()
    internal_module.cron_ip_rate_limiter.clear()
    yield
    coordinator.reset(auto_start=False)
    sync_module.refresh_rate_limiter.clear()
    feeds_module.subscription_mutation_rate_limiter.clear()
    internal_module.cron_ip_rate_limiter.clear()


@pytest.fixture(scope="session")
def rsa_keypair():
    """Generate a throwaway RSA keypair for signing test Supabase JWTs."""
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return private_key, private_key.public_key()


@pytest.fixture
def mock_jwks(monkeypatch, rsa_keypair):
    """Patch PyJWKClient lookup to return the test public key offline."""
    private_key, public_key = rsa_keypair

    class _FakeJWKClient:
        def get_signing_key_from_jwt(self, _token: str):
            return SimpleNamespace(key=public_key)

    monkeypatch.setattr(auth_module, "_get_jwk_client", lambda _url: _FakeJWKClient())

    def _mint_token(
        *,
        user_id: str | None = None,
        email: str = "dev@example.com",
        display_name: str | None = "Alex Dev",
        avatar_url: str | None = "https://example.com/avatar.png",
        exp_offset_seconds: int = 3600,
        audience: str = "authenticated",
        issuer: str | None = None,
        signing_key=None,
    ) -> str:
        settings = get_settings()
        now = int(time.time())
        payload = {
            "sub": user_id or str(uuid4()),
            "email": email,
            "aud": audience,
            "iss": issuer or f"{settings.supabase_url}/auth/v1",
            "iat": now,
            "exp": now + exp_offset_seconds,
            "user_metadata": {
                **({"full_name": display_name} if display_name is not None else {}),
                **({"avatar_url": avatar_url} if avatar_url is not None else {}),
            },
        }
        return jwt.encode(payload, signing_key or private_key, algorithm="RS256")

    return _mint_token


@pytest_asyncio.fixture
async def db_session() -> AsyncGenerator[AsyncSession, None]:
    """Provide an isolated in-memory SQLite async session with FK enforcement enabled."""
    test_engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)

    @event.listens_for(test_engine.sync_engine, "connect")
    def _enable_sqlite_foreign_keys(dbapi_conn, _connection_record) -> None:
        cursor = dbapi_conn.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(
        bind=test_engine,
        class_=AsyncSession,
        expire_on_commit=False,
        autoflush=False,
    )
    async with session_factory() as session:
        yield session

    await test_engine.dispose()


@pytest_asyncio.fixture
async def client(db_session: AsyncSession) -> AsyncGenerator[AsyncClient, None]:
    """Provide an HTTPX AsyncClient wired to the FastAPI app with overridden DB."""
    app = create_app()

    async def _override_get_db() -> AsyncGenerator[AsyncSession, None]:
        yield db_session

    app.dependency_overrides[get_db] = _override_get_db

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as async_client:
        yield async_client

    app.dependency_overrides.clear()


@pytest.fixture
def broken_db_app():
    """Return a FastAPI app whose DB dependency raises a connection error."""
    app = create_app()

    class _BrokenSession:
        async def execute(self, *_args, **_kwargs):
            raise RuntimeError("simulated database outage")

    async def _broken_get_db():
        yield _BrokenSession()

    app.dependency_overrides[get_db] = _broken_get_db
    return app

import ssl
from collections.abc import AsyncGenerator
from pathlib import Path
from typing import Any

import certifi
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from app.core.config import get_settings

_BUNDLED_SUPABASE_CA = Path(__file__).resolve().parents[2] / "certs" / "prod-ca-2021.crt"


def _build_ssl_context(ca_cert: str | None = None) -> ssl.SSLContext:
    """Create a strict TLS context using certifi CAs and an optional provider root CA."""
    ssl_ctx = ssl.create_default_context(cafile=certifi.where())
    ssl_ctx.check_hostname = True
    ssl_ctx.verify_mode = ssl.CERT_REQUIRED

    if ca_cert:
        normalized = ca_cert.strip().replace("\\n", "\n")
        if "BEGIN CERTIFICATE" in normalized:
            ssl_ctx.load_verify_locations(cadata=normalized)
        else:
            ssl_ctx.load_verify_locations(cafile=normalized)

    return ssl_ctx


def build_engine(database_url: str | None = None) -> AsyncEngine:
    """Create an async SQLAlchemy engine configured for PostgreSQL/Supabase or SQLite."""
    settings = get_settings()
    url = database_url or settings.database_url

    connect_args: dict[str, Any] = {}
    engine_kwargs: dict[str, Any] = {
        "echo": False,
        "pool_recycle": 180,
        "pool_pre_ping": True,
    }

    if url.startswith("sqlite"):
        engine_kwargs.pop("pool_recycle", None)
        engine_kwargs.pop("pool_pre_ping", None)
    else:
        is_supabase = "supabase" in url
        if settings.database_ssl or is_supabase:
            ca_cert = settings.database_ssl_ca_cert
            if not ca_cert and is_supabase and _BUNDLED_SUPABASE_CA.is_file():
                ca_cert = str(_BUNDLED_SUPABASE_CA)
            connect_args["ssl"] = _build_ssl_context(ca_cert)
        if settings.database_pooler or "pooler.supabase.com" in url:
            # Required for Supabase Supavisor transaction pooling (port 6543)
            connect_args["statement_cache_size"] = 0
            connect_args["prepared_statement_cache_size"] = 0
        engine_kwargs["pool_size"] = settings.database_pool_size
        engine_kwargs["max_overflow"] = settings.database_max_overflow

    if connect_args:
        engine_kwargs["connect_args"] = connect_args

    return create_async_engine(url, **engine_kwargs)


engine = build_engine()
AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autoflush=False,
)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding an async database session."""
    async with AsyncSessionLocal() as session:
        yield session

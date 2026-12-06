import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.core.config import Settings
from app.core.errors import AppError
from app.core.logging import redact_secrets
from app.core.rate_limit import SlidingWindowRateLimiter
from app.main import create_app


async def test_health_endpoint(client: AsyncClient) -> None:
    response = await client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


async def test_health_ready_ok(client: AsyncClient) -> None:
    response = await client.get("/health/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ready", "database": "ok"}


async def test_health_ready_db_failure_returns_503_envelope(broken_db_app) -> None:
    transport = ASGITransport(app=broken_db_app)
    async with AsyncClient(transport=transport, base_url="http://test") as async_client:
        response = await async_client.get("/health/ready")

    assert response.status_code == 503
    payload = response.json()
    assert payload["error"]["code"] == "SERVICE_UNAVAILABLE"
    assert "Database" in payload["error"]["message"]


async def test_not_found_uses_standard_error_envelope(client: AsyncClient) -> None:
    response = await client.get("/api/v1/does-not-exist")
    assert response.status_code == 404
    payload = response.json()
    assert payload["error"]["code"] == "NOT_FOUND"
    assert isinstance(payload["error"]["message"], str)


async def test_app_error_and_validation_error_envelopes() -> None:
    app = create_app()

    @app.get("/_test/error")
    async def _raise_app_error():
        raise AppError(
            status_code=400,
            code="INVALID_RSS_URL",
            message="Feed is invalid.",
            details={"url": "https://example.com"},
        )

    @app.get("/_test/validate")
    async def _validate(limit: int):
        return {"limit": limit}

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as async_client:
        err_resp = await async_client.get("/_test/error")
        val_resp = await async_client.get("/_test/validate?limit=not-an-int")

    assert err_resp.status_code == 400
    assert err_resp.json() == {
        "error": {
            "code": "INVALID_RSS_URL",
            "message": "Feed is invalid.",
            "details": {"url": "https://example.com"},
        }
    }

    assert val_resp.status_code == 422
    assert val_resp.json()["error"]["code"] == "UNPROCESSABLE_ENTITY"
    assert "errors" in val_resp.json()["error"]["details"]


def test_settings_normalizes_postgres_urls() -> None:
    s1 = Settings(_env_file=None, database_url="postgres://u:p@host:5432/db")
    s2 = Settings(_env_file=None, database_url="postgresql://u:p@host:5432/db")
    s3 = Settings(_env_file=None, database_url="postgresql+asyncpg://u:p@host:5432/db")

    assert s1.database_url == "postgresql+asyncpg://u:p@host:5432/db"
    assert s2.database_url == "postgresql+asyncpg://u:p@host:5432/db"
    assert s3.database_url == "postgresql+asyncpg://u:p@host:5432/db"


def test_settings_rejects_dev_secrets_in_production() -> None:
    with pytest.raises(ValidationError, match="SUPABASE_SERVICE_ROLE_KEY"):
        Settings(
            _env_file=None,
            environment="production",
            supabase_url="https://demo.supabase.co",
        )

    with pytest.raises(ValidationError, match="SUPABASE_URL"):
        Settings(
            _env_file=None,
            environment="production",
            supabase_url="http://insecure.local",
            supabase_service_role_key="prod-service-role",
            ai_api_key="prod-ai-key",
            cron_secret="prod-cron-secret",
        )

    valid = Settings(
        _env_file=None,
        environment="production",
        supabase_url="https://demo.supabase.co/",
        supabase_service_role_key="prod-service-role",
        ai_api_key="prod-ai-key",
        cron_secret="prod-cron-secret",
    )
    assert valid.is_production is True
    assert valid.supabase_url == "https://demo.supabase.co"


def test_secret_redaction_scrubs_sensitive_tokens() -> None:
    raw = (
        "Authorization: Bearer abc123.def456 "
        "x-cron-secret=supersecret123 "
        "key=am_1234567890abcdef "
        "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456"
    )
    redacted = redact_secrets(raw)
    assert "abc123.def456" not in redacted
    assert "supersecret123" not in redacted
    assert "am_1234567890abcdef" not in redacted
    assert "signature123456" not in redacted
    assert "[REDACTED]" in redacted
    assert "[JWT_REDACTED]" in redacted


def test_sliding_window_rate_limiter() -> None:
    limiter = SlidingWindowRateLimiter(max_requests=2, window_seconds=10.0)

    assert limiter.check("user-1", now=100.0) == (True, 0)
    assert limiter.check("user-1", now=102.0) == (True, 0)

    allowed, retry_after = limiter.check("user-1", now=103.0)
    assert allowed is False
    assert retry_after == 7

    with pytest.raises(AppError) as exc_info:
        limiter.enforce("user-1", now=103.0)
    assert exc_info.value.status_code == 429
    assert exc_info.value.headers == {"Retry-After": "7"}

    # After the first hit expires at t=110.0, a new request is allowed
    assert limiter.check("user-1", now=110.1) == (True, 0)


def test_redacting_formatter_scrubs_exception_tracebacks() -> None:
    import logging
    import sys

    from app.core.logging import RedactingFormatter

    formatter = RedactingFormatter("%(levelname)s | %(message)s")
    try:
        raise RuntimeError(
            "Upstream failed with Bearer secretToken12345 and sk-abcdefghijklmnop123"
        )
    except RuntimeError:
        record = logging.LogRecord(
            name="test",
            level=logging.ERROR,
            pathname=__file__,
            lineno=1,
            msg="Unhandled failure",
            args=(),
            exc_info=sys.exc_info(),
        )
    formatted = formatter.format(record)
    assert "secretToken12345" not in formatted
    assert "sk-abcdefghijklmnop123" not in formatted
    assert "[REDACTED]" in formatted


def test_get_client_ip_ignores_spoofed_leftmost_forwarded_for() -> None:
    from starlette.requests import Request

    from app.core.rate_limit import get_client_ip

    def _make_request(headers: list[tuple[bytes, bytes]]) -> Request:
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": headers,
            "client": ("10.0.0.1", 12345),
        }
        return Request(scope)

    req_xff = _make_request([(b"x-forwarded-for", b"1.2.3.4, 203.0.113.9")])
    assert get_client_ip(req_xff) == "203.0.113.9"

    req_render = _make_request(
        [
            (b"x-forwarded-for", b"1.2.3.4, 198.51.100.7"),
            (b"x-render-client-ip", b"203.0.113.42"),
        ]
    )
    assert get_client_ip(req_render) == "203.0.113.42"


def test_secret_redaction_scrubs_database_password() -> None:
    raw = "Connect failed: postgresql+asyncpg://postgres:SuperSecret99@db.supabase.co:5432/postgres"
    redacted = redact_secrets(raw)
    assert "SuperSecret99" not in redacted
    assert "postgresql+asyncpg://postgres:[REDACTED]@db.supabase.co:5432/postgres" in redacted


def test_rate_limiter_enforces_hard_max_keys_cap() -> None:
    limiter = SlidingWindowRateLimiter(max_requests=5, window_seconds=60.0, max_keys=3)
    for idx in range(10):
        limiter.check(f"key-{idx}", now=100.0)
    assert len(limiter._buckets) == 3


def test_production_disables_openapi_docs_and_rejects_wildcard_cors(monkeypatch) -> None:
    with pytest.raises(ValidationError, match="FRONTEND_ORIGINS"):
        Settings(
            _env_file=None,
            environment="production",
            supabase_url="https://demo.supabase.co",
            supabase_service_role_key="prod-service-role",
            ai_api_key="prod-ai-key",
            cron_secret="prod-cron-secret",
            frontend_origins="*",
        )

    prod_settings = Settings(
        _env_file=None,
        environment="production",
        supabase_url="https://demo.supabase.co",
        supabase_service_role_key="prod-service-role",
        ai_api_key="prod-ai-key",
        cron_secret="prod-cron-secret",
        frontend_origins="https://app.feedme.dev",
    )
    monkeypatch.setattr("app.main.get_settings", lambda: prod_settings)
    prod_app = create_app()
    assert prod_app.docs_url is None
    assert prod_app.redoc_url is None
    assert prod_app.openapi_url is None

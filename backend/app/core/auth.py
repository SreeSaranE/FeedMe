import asyncio
import logging
from dataclasses import dataclass
from functools import lru_cache
from typing import Any
from uuid import UUID

import httpx
import jwt
from fastapi import Depends
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from jwt import InvalidTokenError, PyJWKClient, PyJWKClientConnectionError, PyJWKClientError

from app.core.config import get_settings
from app.core.errors import AppError

logger = logging.getLogger(__name__)

_bearer_scheme = HTTPBearer(auto_error=False)
_ALLOWED_ALGORITHMS = ["RS256", "ES256", "EdDSA"]


@dataclass(frozen=True, slots=True)
class AuthenticatedUser:
    """Verified identity extracted from a Supabase Auth JWT."""

    id: str
    email: str
    display_name: str | None = None
    avatar_url: str | None = None


@lru_cache(maxsize=4)
def _get_jwk_client(jwks_url: str) -> PyJWKClient:
    """Return a cached PyJWKClient (10-minute key cache matching Supabase edge TTL)."""
    return PyJWKClient(jwks_url, cache_keys=True, lifespan=600, timeout=5)


def verify_supabase_jwt(token: str) -> AuthenticatedUser:
    """Verify a Supabase Auth Bearer JWT locally against the project's JWKS endpoint."""
    settings = get_settings()
    issuer = f"{settings.supabase_url}/auth/v1"
    jwks_url = f"{issuer}/.well-known/jwks.json"

    try:
        jwk_client = _get_jwk_client(jwks_url)
        signing_key = jwk_client.get_signing_key_from_jwt(token)
        payload: dict[str, Any] = jwt.decode(
            token,
            signing_key.key,
            algorithms=_ALLOWED_ALGORITHMS,
            audience="authenticated",
            issuer=issuer,
        )
    except PyJWKClientConnectionError as exc:
        logger.warning("JWKS endpoint unreachable: %s", exc)
        raise AppError(
            status_code=503,
            code="AUTH_PROVIDER_UNAVAILABLE",
            message="Authentication service is temporarily unavailable.",
        ) from exc
    except (InvalidTokenError, PyJWKClientError) as exc:
        logger.debug("JWT verification failed: %s", exc)
        raise AppError(
            status_code=401,
            code="UNAUTHORIZED",
            message="Invalid or expired authentication token.",
        ) from exc

    user_id = payload.get("sub")
    if not isinstance(user_id, str) or not user_id.strip():
        raise AppError(
            status_code=401,
            code="UNAUTHORIZED",
            message="Authentication token is missing subject claim.",
        )
    try:
        user_id = str(UUID(user_id.strip()))
    except ValueError as exc:
        raise AppError(
            status_code=401,
            code="UNAUTHORIZED",
            message="Authentication token has invalid subject claim.",
        ) from exc

    email = payload.get("email")
    if not isinstance(email, str) or not email.strip():
        raise AppError(
            status_code=401,
            code="UNAUTHORIZED",
            message="Authentication token is missing email claim.",
        )

    metadata = payload.get("user_metadata")
    display_name: str | None = None
    avatar_url: str | None = None
    if isinstance(metadata, dict):
        raw_name = metadata.get("full_name") or metadata.get("name")
        if isinstance(raw_name, str) and raw_name.strip():
            display_name = raw_name.strip()[:120]
        raw_avatar = metadata.get("avatar_url") or metadata.get("picture")
        if isinstance(raw_avatar, str) and raw_avatar.strip():
            avatar_url = raw_avatar.strip()[:512]

    return AuthenticatedUser(
        id=user_id,
        email=email.strip().lower(),
        display_name=display_name,
        avatar_url=avatar_url,
    )


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> AuthenticatedUser:
    """FastAPI dependency that validates the Authorization Bearer token."""
    if credentials is None or credentials.scheme.lower() != "bearer" or not credentials.credentials:
        raise AppError(
            status_code=401,
            code="UNAUTHORIZED",
            message="Missing Bearer authentication token.",
        )
    return await asyncio.to_thread(verify_supabase_jwt, credentials.credentials)


async def delete_supabase_auth_user(user_id: str) -> None:
    """Permanently delete a user from Supabase Auth via the Admin API."""
    settings = get_settings()
    admin_url = f"{settings.supabase_url}/auth/v1/admin/users/{user_id}"
    headers = {
        "Authorization": f"Bearer {settings.supabase_service_role_key}",
        "apikey": settings.supabase_service_role_key,
    }

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.delete(admin_url, headers=headers)
    except httpx.HTTPError as exc:
        logger.error("Failed to reach Supabase Auth Admin API for user deletion: %s", exc)
        raise AppError(
            status_code=503,
            code="AUTH_PROVIDER_UNAVAILABLE",
            message="Unable to complete account deletion right now. Please try again.",
        ) from exc

    # 200/204 means deleted; 404 means already absent in Supabase Auth
    if response.status_code not in (200, 204, 404):
        logger.error(
            "Supabase Auth Admin API returned %s during user deletion",
            response.status_code,
        )
        raise AppError(
            status_code=503,
            code="AUTH_PROVIDER_ERROR",
            message="Unable to delete authentication credentials. Please try again.",
        )

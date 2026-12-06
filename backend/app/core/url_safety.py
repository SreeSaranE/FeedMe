import asyncio
import hashlib
import ipaddress
import socket
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlparse, urlunparse

import httpcore
import httpx

from app.core.errors import AppError

_BLOCKED_HOSTNAMES = {
    "localhost",
    "localhost.localdomain",
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
}

_TRACKING_PARAMS = {
    "fbclid",
    "gclid",
    "ref",
    "source",
    "mc_cid",
    "mc_eid",
    "igshid",
    "s",
}

DEFAULT_USER_AGENT = "FeedMeBot/1.0 (+https://feedme.app)"


def _is_disallowed_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if (
        isinstance(ip_obj, ipaddress.IPv6Address)
        and ip_obj.ipv4_mapped is not None
        and _is_disallowed_ip(ip_obj.ipv4_mapped)
    ):
        return True
    return (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    )


def _resolve_and_validate_host(hostname: str, port: int) -> str:
    """Resolve hostname, reject any disallowed internal IP, and return a pinned public IP."""
    normalized = hostname.strip().lower().rstrip(".")
    if not normalized:
        raise ValueError("URL must include a valid hostname")

    if normalized in _BLOCKED_HOSTNAMES or normalized.endswith(
        (".local", ".internal", ".localhost")
    ):
        raise ValueError("URL hostname is not allowed")

    try:
        ip_obj = ipaddress.ip_address(normalized)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_disallowed_ip(ip_obj):
            raise ValueError("URL cannot target private, loopback, or link-local IP addresses")
        return str(ip_obj)

    try:
        addr_infos = socket.getaddrinfo(normalized, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError("URL hostname could not be resolved") from exc

    validated_ips: list[str] = []
    for info in addr_infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        try:
            resolved_ip = ipaddress.ip_address(raw_ip)
        except ValueError:
            continue
        if _is_disallowed_ip(resolved_ip):
            raise ValueError("URL resolves to a disallowed internal IP address")
        validated_ips.append(str(resolved_ip))

    if not validated_ips:
        raise ValueError("URL hostname did not resolve to any valid IP address")

    return validated_ips[0]


class _SafeAsyncNetworkBackend(httpcore.AnyIOBackend):
    """Network backend that validates DNS results and pins the resolved IP at connect time."""

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        try:
            pinned_ip = await asyncio.to_thread(_resolve_and_validate_host, host, port)
        except ValueError as exc:
            raise httpcore.ConnectError(str(exc)) from exc
        return await super().connect_tcp(
            pinned_ip,
            port,
            timeout=timeout,
            local_address=local_address,
            socket_options=socket_options,
        )


def build_safe_http_client(
    *,
    timeout_seconds: float = 15.0,
    limits: httpx.Limits | None = None,
) -> httpx.AsyncClient:
    """Build an AsyncClient that pins validated public IPs to prevent DNS-rebinding SSRF."""
    transport = httpx.AsyncHTTPTransport(limits=limits) if limits else httpx.AsyncHTTPTransport()
    transport._pool._network_backend = _SafeAsyncNetworkBackend()
    return httpx.AsyncClient(
        transport=transport,
        timeout=httpx.Timeout(timeout_seconds),
        follow_redirects=False,
    )


def validate_external_url(url: str, *, check_dns: bool = True) -> str:
    """Validate an external RSS or article URL against SSRF attacks.

    Allows both HTTP and HTTPS (many legacy RSS feeds redirect HTTP -> HTTPS),
    while blocking non-HTTP schemes, embedded credentials, local/metadata hostnames,
    and private/loopback/link-local IP addresses.
    """
    cleaned = url.strip()
    if not cleaned:
        raise ValueError("URL must not be empty")

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("URL must use HTTP or HTTPS")

    if parsed.username or parsed.password:
        raise ValueError("URL must not contain embedded credentials")

    hostname = (parsed.hostname or "").strip().lower().rstrip(".")
    if not hostname:
        raise ValueError("URL must include a valid hostname")

    if hostname in _BLOCKED_HOSTNAMES or hostname.endswith((".local", ".internal", ".localhost")):
        raise ValueError("URL hostname is not allowed")

    try:
        ip_obj = ipaddress.ip_address(hostname)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_disallowed_ip(ip_obj):
            raise ValueError("URL cannot target private, loopback, or link-local IP addresses")
        return cleaned

    if not check_dns:
        return cleaned

    port = parsed.port or (443 if scheme == "https" else 80)
    _resolve_and_validate_host(hostname, port)
    return cleaned


def canonicalize_url(url: str) -> str:
    """Normalize a URL for consistent deduplication across feeds and articles."""
    parsed = urlparse(url.strip())
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower().rstrip(".")

    netloc = hostname
    if parsed.port is not None:
        is_default_port = (scheme == "http" and parsed.port == 80) or (
            scheme == "https" and parsed.port == 443
        )
        if not is_default_port:
            netloc = f"{hostname}:{parsed.port}"

    path = parsed.path or "/"
    if path != "/" and path.endswith("/"):
        path = path.rstrip("/")

    filtered_query = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_PARAMS
    ]
    filtered_query.sort(key=lambda item: (item[0], item[1]))
    query = urlencode(filtered_query)

    return urlunparse((scheme, netloc, path, "", query, ""))


def hash_url(canonical_url: str) -> str:
    """Return SHA-256 hex digest of a canonical URL."""
    return hashlib.sha256(canonical_url.encode("utf-8")).hexdigest()


def sanitize_http_url(
    raw: str | None,
    *,
    base_url: str | None = None,
    max_length: int = 1024,
) -> str | None:
    """Return a clean http(s) URL (resolving relative paths when base_url is set), else None."""
    if not raw or not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed:
        return None

    candidate = urljoin(base_url, trimmed) if base_url else trimmed
    parsed = urlparse(candidate)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        return None
    if len(candidate) > max_length:
        return None
    return candidate


@dataclass(frozen=True, slots=True)
class SafeFetchResult:
    final_url: str
    status_code: int
    content_type: str
    body: bytes
    etag: str | None = None
    last_modified: str | None = None


async def safe_fetch_bytes(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    headers: dict[str, str] | None = None,
    timeout_seconds: float = 15.0,
    max_bytes: int = 5 * 1024 * 1024,
    max_redirects: int = 5,
) -> SafeFetchResult:
    """Fetch a URL with hop-by-hop SSRF validation and a strict streaming byte cap."""
    current_url = await asyncio.to_thread(validate_external_url, url)
    req_headers = {"User-Agent": DEFAULT_USER_AGENT, **(headers or {})}

    owns_client = client is None
    req_timeout = httpx.Timeout(timeout_seconds)
    http_client = client or build_safe_http_client(timeout_seconds=timeout_seconds)

    try:
        for _ in range(max_redirects + 1):
            async with http_client.stream(
                "GET", current_url, headers=req_headers, timeout=req_timeout
            ) as response:
                if response.status_code in (301, 302, 303, 307, 308):
                    location = response.headers.get("location")
                    if not location:
                        raise AppError(
                            status_code=400,
                            code="INVALID_RSS_URL",
                            message="Redirect response did not include a Location header.",
                        )
                    next_url = urljoin(current_url, location)
                    try:
                        current_url = await asyncio.to_thread(validate_external_url, next_url)
                    except ValueError as exc:
                        raise AppError(
                            status_code=400,
                            code="INVALID_RSS_URL",
                            message=f"Blocked redirect target: {exc}",
                        ) from exc
                    continue

                if response.status_code == 304:
                    return SafeFetchResult(
                        final_url=current_url,
                        status_code=304,
                        content_type=response.headers.get("content-type", ""),
                        body=b"",
                        etag=response.headers.get("etag"),
                        last_modified=response.headers.get("last-modified"),
                    )

                chunks: list[bytes] = []
                total = 0
                async for chunk in response.aiter_bytes():
                    total += len(chunk)
                    if total > max_bytes:
                        raise AppError(
                            status_code=400,
                            code="FEED_TOO_LARGE",
                            message=f"Feed response exceeded maximum size of {max_bytes} bytes.",
                        )
                    chunks.append(chunk)

                return SafeFetchResult(
                    final_url=current_url,
                    status_code=response.status_code,
                    content_type=response.headers.get("content-type", ""),
                    body=b"".join(chunks),
                    etag=response.headers.get("etag"),
                    last_modified=response.headers.get("last-modified"),
                )

        raise AppError(
            status_code=400,
            code="TOO_MANY_REDIRECTS",
            message=f"Feed URL exceeded maximum of {max_redirects} redirects.",
        )
    finally:
        if owns_client:
            await http_client.aclose()

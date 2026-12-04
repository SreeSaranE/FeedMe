from dataclasses import dataclass

import httpx

from app.core.errors import AppError
from app.core.url_safety import safe_fetch_bytes

MAX_FEED_BYTES = 5 * 1024 * 1024
FEED_TIMEOUT_SECONDS = 15.0


@dataclass(frozen=True, slots=True)
class FeedFetchOutcome:
    status: str  # "ok", "not_modified", "permanent_error", "transient_error"
    final_url: str
    body: bytes = b""
    etag: str | None = None
    last_modified: str | None = None
    error: str | None = None


async def fetch_feed(
    url: str,
    *,
    etag: str | None = None,
    last_modified: str | None = None,
    client: httpx.AsyncClient | None = None,
) -> FeedFetchOutcome:
    """Fetch an RSS/Atom feed with conditional GET headers and SSRF/byte guards."""
    headers: dict[str, str] = {
        "Accept": (
            "application/rss+xml, application/atom+xml, application/xml, "
            "text/xml;q=0.9, */*;q=0.1"
        ),
    }
    if etag:
        headers["If-None-Match"] = etag
    if last_modified:
        headers["If-Modified-Since"] = last_modified

    try:
        res = await safe_fetch_bytes(
            url,
            client=client,
            headers=headers,
            timeout_seconds=FEED_TIMEOUT_SECONDS,
            max_bytes=MAX_FEED_BYTES,
        )
    except ValueError as exc:
        return FeedFetchOutcome(
            status="permanent_error",
            final_url=url,
            error=f"URL safety check failed: {exc}",
        )
    except AppError as exc:
        is_perm = exc.code in ("INVALID_RSS_URL", "FEED_TOO_LARGE")
        status = "permanent_error" if is_perm else "transient_error"
        return FeedFetchOutcome(
            status=status,
            final_url=url,
            error=exc.message,
        )
    except httpx.HTTPError as exc:
        return FeedFetchOutcome(
            status="transient_error",
            final_url=url,
            error=f"HTTP error: {type(exc).__name__}",
        )

    if res.status_code == 304:
        return FeedFetchOutcome(
            status="not_modified",
            final_url=res.final_url,
            etag=res.etag or etag,
            last_modified=res.last_modified or last_modified,
        )

    if res.status_code in (404, 410):
        return FeedFetchOutcome(
            status="permanent_error",
            final_url=res.final_url,
            error=f"Feed returned HTTP {res.status_code}",
        )

    if res.status_code >= 400:
        return FeedFetchOutcome(
            status="transient_error",
            final_url=res.final_url,
            error=f"Feed returned HTTP {res.status_code}",
        )

    return FeedFetchOutcome(
        status="ok",
        final_url=res.final_url,
        body=res.body,
        etag=res.etag,
        last_modified=res.last_modified,
    )

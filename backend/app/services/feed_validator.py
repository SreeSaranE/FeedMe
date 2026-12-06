import asyncio
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from html import escape
from urllib.parse import urljoin, urlparse

import feedparser
import httpx

from app.core.errors import AppError
from app.core.url_safety import (
    canonicalize_url,
    safe_fetch_bytes,
    sanitize_http_url,
    validate_external_url,
)

_ALTERNATE_LINK_RE = re.compile(
    r"<link\b[^>]*\brel=[\"'][^\"']*\balternate\b[^\"']*[\"'][^>]*>",
    re.IGNORECASE,
)
_TYPE_RSS_RE = re.compile(
    r"\btype=[\"']application/(?:rss|atom)\+xml[\"']",
    re.IGNORECASE,
)
_HREF_RE = re.compile(r"\bhref=[\"']([^\"']+)[\"']", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class ValidatedFeed:
    canonical_url: str
    title: str
    site_url: str | None
    icon_url: str | None


def _discover_alternate_feed_url(html_text: str, base_url: str) -> str | None:
    """Extract the first RSS/Atom <link rel='alternate'> URL from an HTML page."""
    for match in _ALTERNATE_LINK_RE.finditer(html_text[:100_000]):
        tag = match.group(0)
        if not _TYPE_RSS_RE.search(tag):
            continue
        href_match = _HREF_RE.search(tag)
        if href_match:
            return urljoin(base_url, href_match.group(1).strip())
    return None


def _parse_feed_sync(raw_bytes: bytes, final_url: str) -> ValidatedFeed | None:
    """Parse RSS/Atom bytes synchronously using feedparser."""
    parsed = feedparser.parse(raw_bytes)
    has_version = bool(getattr(parsed, "version", ""))
    entries = getattr(parsed, "entries", []) or []
    feed_meta = getattr(parsed, "feed", {}) or {}

    if not has_version and not entries:
        return None
    if not entries:
        return None

    title = (feed_meta.get("title") or "").strip()
    if not title:
        title = urlparse(final_url).hostname or "Custom Feed"

    raw_site_url = (feed_meta.get("link") or "").strip() or None
    site_url = sanitize_http_url(raw_site_url, base_url=final_url)

    raw_icon_url: str | None = None
    if isinstance(feed_meta.get("icon"), str) and feed_meta["icon"].strip():
        raw_icon_url = feed_meta["icon"].strip()
    elif isinstance(feed_meta.get("image"), dict):
        href = feed_meta["image"].get("href") or feed_meta["image"].get("url")
        if isinstance(href, str) and href.strip():
            raw_icon_url = href.strip()
    icon_url = sanitize_http_url(raw_icon_url, base_url=site_url or final_url)

    return ValidatedFeed(
        canonical_url=canonicalize_url(final_url),
        title=title[:255],
        site_url=site_url,
        icon_url=icon_url,
    )


async def validate_and_discover_feed(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> ValidatedFeed:
    """Fetch and validate an RSS/Atom feed URL, with HTML alternate-link discovery."""
    try:
        await asyncio.to_thread(validate_external_url, url)
    except ValueError as exc:
        raise AppError(
            status_code=400,
            code="INVALID_RSS_URL",
            message=str(exc),
            details={"url": url},
        ) from exc

    try:
        result = await safe_fetch_bytes(url, client=client, timeout_seconds=15.0)
    except AppError:
        raise
    except httpx.HTTPError as exc:
        raise AppError(
            status_code=400,
            code="FEED_UNREACHABLE",
            message="Could not reach the provided feed URL.",
            details={"url": url},
        ) from exc

    if result.status_code >= 400:
        raise AppError(
            status_code=400,
            code="FEED_UNREACHABLE",
            message=f"Feed URL returned HTTP {result.status_code}.",
            details={"url": url, "status_code": result.status_code},
        )

    validated = await asyncio.to_thread(_parse_feed_sync, result.body, result.final_url)
    if validated is not None:
        return validated

    # Attempt HTML <link rel="alternate" type="application/rss+xml|atom+xml"> discovery
    if "html" in result.content_type.lower() or b"<html" in result.body[:2048].lower():
        html_text = result.body.decode("utf-8", errors="ignore")
        discovered = _discover_alternate_feed_url(html_text, result.final_url)
        if discovered:
            try:
                await asyncio.to_thread(validate_external_url, discovered)
                sub_res = await safe_fetch_bytes(discovered, client=client, timeout_seconds=15.0)
            except (ValueError, AppError, httpx.HTTPError):
                sub_res = None

            if sub_res is not None and sub_res.status_code < 400:
                validated = await asyncio.to_thread(
                    _parse_feed_sync, sub_res.body, sub_res.final_url
                )
                if validated is not None:
                    return validated

    raise AppError(
        status_code=400,
        code="INVALID_RSS_URL",
        message="The URL did not return a valid RSS or Atom feed with entries.",
        details={"url": url},
    )


_DTD_OR_ENTITY_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


def parse_opml_urls(opml_xml: str, *, max_urls: int = 50) -> list[tuple[str, str | None]]:
    """Extract `(xmlUrl, title)` pairs from an OPML 2.0 document."""
    stripped = opml_xml.strip()
    if _DTD_OR_ENTITY_RE.search(stripped):
        raise AppError(
            status_code=400,
            code="INVALID_OPML",
            message="OPML documents with DTD or ENTITY declarations are not allowed.",
        )
    try:
        root = ET.fromstring(stripped)
    except ET.ParseError as exc:
        raise AppError(
            status_code=400,
            code="INVALID_OPML",
            message="Provided OPML XML could not be parsed.",
        ) from exc

    seen: set[str] = set()
    extracted: list[tuple[str, str | None]] = []

    for outline in root.iter("outline"):
        xml_url = (outline.attrib.get("xmlUrl") or outline.attrib.get("xmlurl") or "").strip()
        if not xml_url:
            continue
        if xml_url in seen:
            continue
        seen.add(xml_url)
        raw_title = (outline.attrib.get("title") or outline.attrib.get("text") or "").strip()
        title = raw_title[:160] or None
        extracted.append((xml_url, title))
        if len(extracted) >= max_urls:
            break

    return extracted


def build_opml_xml(feeds: list[tuple[str, str, str | None]]) -> str:
    """Serialize `(title, canonical_url, site_url)` tuples into OPML 2.0 XML."""
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<opml version="2.0">',
        "  <head>",
        "    <title>FeedMe Subscriptions</title>",
        "  </head>",
        "  <body>",
    ]
    for title, xml_url, html_url in feeds:
        t = escape(title, quote=True)
        u = escape(xml_url, quote=True)
        if html_url:
            h = escape(html_url, quote=True)
            lines.append(
                f'    <outline type="rss" text="{t}" title="{t}" xmlUrl="{u}" htmlUrl="{h}" />'
            )
        else:
            lines.append(f'    <outline type="rss" text="{t}" title="{t}" xmlUrl="{u}" />')
    lines.extend(["  </body>", "</opml>"])
    return "\n".join(lines)

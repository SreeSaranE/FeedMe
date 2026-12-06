import asyncio
import calendar
import html
import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urljoin

import feedparser

from app.core.url_safety import sanitize_http_url
from app.db.base import utc_now

MAX_ITEMS_PER_FEED = 10
MAX_ARTICLE_AGE_DAYS = 7

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")
_IMG_SRC_RE = re.compile(r"<img\b[^>]*\bsrc=[\"']([^\"']+)[\"']", re.IGNORECASE)
_BAD_IMAGE_SUBSTRINGS = (
    "pixel",
    "tracker",
    "beacon",
    "spacer",
    "1x1",
    "gravatar.com/avatar",
    "feeds.feedburner.com",
    "doubleclick.net",
)


@dataclass(frozen=True, slots=True)
class ParsedFeedEntry:
    external_guid: str | None
    url: str
    title: str
    author: str | None
    published_at: datetime
    image_url: str | None
    summary_text: str
    feed_tags: list[str]


def strip_html(raw: str | None) -> str:
    """Convert HTML snippet to clean plain text."""
    if not raw:
        return ""
    text = _HTML_TAG_RE.sub(" ", raw)
    text = html.unescape(text)
    return _WHITESPACE_RE.sub(" ", text).strip()


def _is_valid_hero_image(url: str | None) -> bool:
    if not url:
        return False
    lower = url.strip().lower()
    if not lower.startswith(("http://", "https://")):
        return False
    if lower.endswith((".svg", ".ico")):
        return False
    return not any(token in lower for token in _BAD_IMAGE_SUBSTRINGS)


def _extract_image_url(entry: Any, base_url: str, raw_html: str) -> str | None:
    # 1. media:content / media:thumbnail
    for attr in ("media_content", "media_thumbnail"):
        items = entry.get(attr) or []
        for item in items:
            if isinstance(item, dict):
                candidate = item.get("url")
                if isinstance(candidate, str):
                    resolved = urljoin(base_url, candidate.strip())
                    if _is_valid_hero_image(resolved):
                        return resolved

    # 2. enclosures
    for enc in entry.get("enclosures") or []:
        if isinstance(enc, dict):
            enc_type = str(enc.get("type") or "").lower()
            href = enc.get("href") or enc.get("url")
            if isinstance(href, str) and (not enc_type or enc_type.startswith("image/")):
                resolved = urljoin(base_url, href.strip())
                if _is_valid_hero_image(resolved):
                    return resolved

    # 3. Fallback: first usable <img> in HTML summary/content
    for match in _IMG_SRC_RE.finditer(raw_html[:20_000]):
        resolved = urljoin(base_url, html.unescape(match.group(1).strip()))
        if _is_valid_hero_image(resolved):
            return resolved

    return None


def _parse_entry_date(entry: Any, fallback: datetime) -> datetime:
    for field in ("published_parsed", "updated_parsed", "created_parsed"):
        ts_struct = entry.get(field)
        if ts_struct is not None:
            try:
                epoch = calendar.timegm(ts_struct)
                dt = datetime.fromtimestamp(epoch, tz=UTC)
                # Guard against far-future clock skew in broken feeds
                if dt <= fallback + timedelta(days=1):
                    return dt
            except (TypeError, ValueError, OverflowError):
                continue
    return fallback


def _extract_raw_html(entry: Any) -> str:
    content_list = entry.get("content") or []
    if isinstance(content_list, list) and content_list:
        first = content_list[0]
        if isinstance(first, dict) and isinstance(first.get("value"), str):
            return first["value"]
    summary = entry.get("summary") or entry.get("description") or ""
    return summary if isinstance(summary, str) else ""


def _parse_feed_entries_sync(
    raw_bytes: bytes,
    feed_url: str,
    *,
    max_items: int = MAX_ITEMS_PER_FEED,
    max_age_days: int = MAX_ARTICLE_AGE_DAYS,
    now: datetime | None = None,
) -> list[ParsedFeedEntry]:
    parsed = feedparser.parse(raw_bytes)
    entries = getattr(parsed, "entries", []) or []
    reference_now = now or utc_now()
    oldest_allowed = reference_now - timedelta(days=max_age_days)

    results: list[ParsedFeedEntry] = []
    for entry in entries:
        raw_link = (entry.get("link") or "").strip()
        if not raw_link:
            continue
        link = sanitize_http_url(raw_link, base_url=feed_url, max_length=2048)
        if not link:
            continue

        title = strip_html(entry.get("title") or "")
        if not title:
            continue

        published_at = _parse_entry_date(entry, reference_now)
        if published_at < oldest_allowed:
            continue

        guid = (entry.get("id") or entry.get("guid") or "").strip() or None
        author = (entry.get("author") or "").strip()[:200] or None

        raw_html = _extract_raw_html(entry)
        summary_text = strip_html(raw_html)
        image_url = _extract_image_url(entry, link, raw_html)

        tags: list[str] = []
        for tag_obj in entry.get("tags") or []:
            if isinstance(tag_obj, dict):
                term = (tag_obj.get("term") or tag_obj.get("label") or "").strip()
                if term and term not in tags:
                    tags.append(term[:64])
            if len(tags) >= 8:
                break

        results.append(
            ParsedFeedEntry(
                external_guid=guid,
                url=link,
                title=title[:500],
                author=author,
                published_at=published_at,
                image_url=image_url,
                summary_text=summary_text,
                feed_tags=tags,
            )
        )
        if len(results) >= max_items:
            break

    return results


async def parse_feed_entries(
    raw_bytes: bytes,
    feed_url: str,
    *,
    max_items: int = MAX_ITEMS_PER_FEED,
    max_age_days: int = MAX_ARTICLE_AGE_DAYS,
    now: datetime | None = None,
) -> list[ParsedFeedEntry]:
    """Parse RSS/Atom entries off the event loop."""
    return await asyncio.to_thread(
        _parse_feed_entries_sync,
        raw_bytes,
        feed_url,
        max_items=max_items,
        max_age_days=max_age_days,
        now=now,
    )

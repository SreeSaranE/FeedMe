import asyncio
import logging

import httpx
import trafilatura

from app.core.errors import AppError
from app.core.url_safety import safe_fetch_bytes
from app.pipeline.parser import strip_html

logger = logging.getLogger(__name__)

MIN_RSS_TEXT_CHARS = 300
MAX_EXTRACTED_CHARS = 6_000
MAX_STORED_EXCERPT_CHARS = 1_500
MAX_ARTICLE_HTML_BYTES = 3 * 1024 * 1024
ARTICLE_TIMEOUT_SECONDS = 10.0


def _extract_html_text_sync(html_bytes: bytes, url: str) -> str:
    """Extract main article body text from HTML using trafilatura."""
    html_str = html_bytes.decode("utf-8", errors="ignore")
    extracted = trafilatura.extract(
        html_str,
        url=url,
        include_comments=False,
        include_tables=False,
        favor_precision=True,
    )
    if extracted and extracted.strip():
        return extracted.strip()
    return strip_html(html_str)


async def extract_article_text(
    url: str,
    rss_text: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> str:
    """Return enriched article text (up to 6,000 chars), scraping only when RSS text is short."""
    cleaned_rss = rss_text.strip()
    if len(cleaned_rss) >= MIN_RSS_TEXT_CHARS:
        return cleaned_rss[:MAX_EXTRACTED_CHARS]

    try:
        res = await safe_fetch_bytes(
            url,
            client=client,
            headers={"Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"},
            timeout_seconds=ARTICLE_TIMEOUT_SECONDS,
            max_bytes=MAX_ARTICLE_HTML_BYTES,
        )
    except (ValueError, AppError, httpx.HTTPError) as exc:
        logger.debug("Skipping HTML extraction for %s: %s", url, exc)
        return cleaned_rss[:MAX_EXTRACTED_CHARS]

    if res.status_code >= 400 or not res.body:
        return cleaned_rss[:MAX_EXTRACTED_CHARS]

    extracted = await asyncio.to_thread(_extract_html_text_sync, res.body, res.final_url)
    if len(extracted) > len(cleaned_rss):
        return extracted[:MAX_EXTRACTED_CHARS]
    return cleaned_rss[:MAX_EXTRACTED_CHARS]


def truncate_excerpt(text: str) -> str | None:
    """Truncate cleaned article text to 1,500 chars for compact PostgreSQL storage."""
    cleaned = text.strip()
    if not cleaned:
        return None
    return cleaned[:MAX_STORED_EXCERPT_CHARS]

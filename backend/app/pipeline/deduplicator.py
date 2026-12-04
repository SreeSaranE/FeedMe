import hashlib
import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.url_safety import canonicalize_url, hash_url
from app.db.models import Article

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def compute_content_hash(title: str, text: str) -> str:
    """Compute a normalized SHA-256 fingerprint for syndication deduplication."""
    norm_title = _NON_ALNUM_RE.sub(" ", title.lower()).strip()
    norm_body = _NON_ALNUM_RE.sub(" ", text[:500].lower()).strip()
    combined = f"{norm_title}|{norm_body}"
    return hashlib.sha256(combined.encode("utf-8")).hexdigest()


def normalize_article_identity(url: str) -> tuple[str, str]:
    """Return `(canonical_url, url_hash)` for an article URL."""
    canonical = canonicalize_url(url)
    return canonical, hash_url(canonical)


async def find_existing_duplicates(
    db: AsyncSession,
    *,
    source_id: str,
    url_hashes: list[str],
    external_guids: list[str],
) -> tuple[set[str], set[str]]:
    """Query existing url_hashes (global) and external_guids (per source)."""
    existing_url_hashes: set[str] = set()
    if url_hashes:
        rows = (
            await db.execute(select(Article.url_hash).where(Article.url_hash.in_(url_hashes)))
        ).scalars().all()
        existing_url_hashes = set(rows)

    existing_guids: set[str] = set()
    if external_guids:
        rows = (
            await db.execute(
                select(Article.external_guid).where(
                    Article.source_id == source_id,
                    Article.external_guid.in_(external_guids),
                )
            )
        ).scalars().all()
        existing_guids = {g for g in rows if g is not None}

    return existing_url_hashes, existing_guids

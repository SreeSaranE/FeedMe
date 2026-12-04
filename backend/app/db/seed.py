"""Idempotent curated topic and RSS catalog seeder.

Ported from mobile-BYOK/src/constants/topics.ts (16 topics, curated feeds).
Run via: `python -m app.db.seed`
"""

import asyncio
import logging
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.url_safety import canonicalize_url, hash_url
from app.db.models import RssSource, Topic
from app.db.session import AsyncSessionLocal, engine

logger = logging.getLogger(__name__)

_REJECT_GADGETS = (
    "Reject consumer gadget news, reviews, deals and general tech-industry gossip."
)


@dataclass(frozen=True, slots=True)
class SeedFeed:
    name: str
    url: str
    default: bool = False
    mixed: bool = False


@dataclass(frozen=True, slots=True)
class SeedTopic:
    id: str
    label: str
    icon: str
    relevance_hint: str
    feeds: tuple[SeedFeed, ...]


CURATED_TOPICS: tuple[SeedTopic, ...] = (
    SeedTopic(
        id="ai",
        label="AI",
        icon="sparkles",
        relevance_hint=(
            "Artificial Intelligence: LLMs, machine learning, AI features and hardware, "
            f"open weights, research. {_REJECT_GADGETS}"
        ),
        feeds=(
            SeedFeed("Google Blog (AI)", "https://blog.google/technology/ai/rss/", default=True),
            SeedFeed("Google DeepMind", "https://deepmind.google/blog/rss.xml"),
            SeedFeed("MIT News - AI", "https://news.mit.edu/rss/topic/artificial-intelligence2"),
            SeedFeed(
                "NVIDIA Technical Blog", "https://developer.nvidia.com/blog/feed/", mixed=True
            ),
            SeedFeed(
                "OpenAI News & Engineering", "https://openai.com/news/rss.xml", default=True
            ),
            SeedFeed("Hugging Face Blog", "https://huggingface.co/blog/feed.xml", default=True),
            SeedFeed("Simon Willison", "https://simonwillison.net/atom/everything/", mixed=True),
            SeedFeed(
                "TechCrunch AI",
                "https://techcrunch.com/category/artificial-intelligence/feed/",
                default=True,
            ),
            SeedFeed("Ars Technica AI", "https://arstechnica.com/ai/feed/"),
            SeedFeed(
                "AWS Machine Learning Blog",
                "https://aws.amazon.com/blogs/machine-learning/feed/",
            ),
            SeedFeed("Import AI", "https://importai.substack.com/feed"),
        ),
    ),
    SeedTopic(
        id="engineering",
        label="Engineering",
        icon="construct",
        relevance_hint=(
            "Software Engineering: architecture, system design, infrastructure, programming "
            f"languages, frameworks, DevOps, engineering practices and culture. {_REJECT_GADGETS}"
        ),
        feeds=(
            SeedFeed("Cloudflare Blog", "https://blog.cloudflare.com/rss/", default=True),
            SeedFeed(
                "The Pragmatic Engineer",
                "https://blog.pragmaticengineer.com/rss/",
                default=True,
            ),
            SeedFeed("Hacker News", "https://hnrss.org/frontpage", mixed=True),
            SeedFeed("InfoQ", "https://feed.infoq.com/", default=True),
            SeedFeed("Martin Fowler", "https://martinfowler.com/feed.atom"),
            SeedFeed("Netflix Tech Blog", "https://netflixtechblog.com/feed", default=True),
            SeedFeed("Stack Overflow Blog", "https://stackoverflow.blog/feed/"),
            SeedFeed("GitHub Blog", "https://github.blog/feed/", mixed=True),
            SeedFeed("ByteByteGo", "https://blog.bytebytego.com/feed"),
        ),
    ),
    SeedTopic(
        id="open-source",
        label="Open Source",
        icon="git-branch",
        relevance_hint=(
            "Open Source: FOSS, open-source projects, developer tools, libraries, "
            f"open weights. {_REJECT_GADGETS}"
        ),
        feeds=(
            SeedFeed(
                "GitHub Blog (Open Source)",
                "https://github.blog/open-source/feed/",
                default=True,
            ),
            SeedFeed("LWN.net", "https://lwn.net/headlines/rss", default=True),
            SeedFeed("It's FOSS", "https://itsfoss.com/feed/", default=True),
            SeedFeed(
                "Linux Foundation", "https://www.linuxfoundation.org/blog/rss.xml", default=True
            ),
            SeedFeed("The New Stack", "https://thenewstack.io/feed/", mixed=True),
            SeedFeed("OpenSSF Blog", "https://openssf.org/feed/"),
        ),
    ),
    SeedTopic(
        id="security",
        label="Security",
        icon="shield-checkmark",
        relevance_hint=(
            "Cybersecurity: vulnerabilities, breaches, malware, privacy, "
            "security research and practice."
        ),
        feeds=(
            SeedFeed("Krebs on Security", "https://krebsonsecurity.com/feed/", default=True),
            SeedFeed("BleepingComputer", "https://www.bleepingcomputer.com/feed/", default=True),
            SeedFeed(
                "The Hacker News", "https://feeds.feedburner.com/TheHackersNews", default=True
            ),
            SeedFeed(
                "Schneier on Security", "https://www.schneier.com/feed/atom/", default=True
            ),
            SeedFeed("Ars Technica Security", "https://arstechnica.com/security/feed/"),
        ),
    ),
    SeedTopic(
        id="startups",
        label="Startups",
        icon="rocket",
        relevance_hint=(
            "Startups: funding rounds, launches, founders, product strategy and venture capital."
        ),
        feeds=(
            SeedFeed(
                "TechCrunch Startups",
                "https://techcrunch.com/category/startups/feed/",
                default=True,
            ),
            SeedFeed("Crunchbase News", "https://news.crunchbase.com/feed/", default=True),
            SeedFeed("Product Hunt", "https://www.producthunt.com/feed", default=True),
            SeedFeed(
                "TechCrunch Venture",
                "https://techcrunch.com/category/venture/feed/",
                default=True,
            ),
            SeedFeed("Y Combinator Blog", "https://www.ycombinator.com/blog/feed"),
        ),
    ),
    SeedTopic(
        id="science",
        label="Science",
        icon="flask",
        relevance_hint=(
            "Science: research findings, discoveries and breakthroughs in physics, biology, "
            "chemistry, mathematics and technology."
        ),
        feeds=(
            SeedFeed("ScienceDaily", "https://www.sciencedaily.com/rss/all.xml", default=True),
            SeedFeed("Quanta Magazine", "https://www.quantamagazine.org/feed/", default=True),
            SeedFeed("NASA", "https://www.nasa.gov/feed/", default=True),
            SeedFeed("Science News", "https://www.sciencenews.org/feed", default=True),
            SeedFeed("Phys.org", "https://phys.org/rss-feed/"),
        ),
    ),
    SeedTopic(
        id="space",
        label="Space",
        icon="planet",
        relevance_hint=(
            "Space: missions, launches, astronomy, astrophysics and the space industry."
        ),
        feeds=(
            SeedFeed("Space.com", "https://www.space.com/feeds/all", default=True),
            SeedFeed(
                "NASA News Releases", "https://www.nasa.gov/news-release/feed/", default=True
            ),
            SeedFeed("SpaceNews", "https://spacenews.com/feed/", default=True),
            SeedFeed("Universe Today", "https://www.universetoday.com/feed", default=True),
            SeedFeed("Ars Technica Space", "https://arstechnica.com/space/feed/"),
        ),
    ),
    SeedTopic(
        id="health",
        label="Health",
        icon="medkit",
        relevance_hint=(
            "Health: medical research, public health, medicine, nutrition and mental health. "
            "Reject ads and unsupported wellness claims."
        ),
        feeds=(
            SeedFeed("STAT News", "https://www.statnews.com/feed/", default=True),
            SeedFeed(
                "ScienceDaily Health",
                "https://www.sciencedaily.com/rss/health_medicine.xml",
                default=True,
            ),
            SeedFeed(
                "ScienceDaily Mind & Brain",
                "https://www.sciencedaily.com/rss/mind_brain.xml",
                default=True,
            ),
            SeedFeed("NPR Health", "https://feeds.npr.org/1128/rss.xml", default=True),
            SeedFeed("WHO News", "https://www.who.int/rss-feeds/news-english.xml"),
        ),
    ),
    SeedTopic(
        id="fitness",
        label="Fitness",
        icon="barbell",
        relevance_hint=(
            "Fitness: exercise, training, sports science, nutrition for performance "
            "and healthy habits. Reject product promotions."
        ),
        feeds=(
            SeedFeed("Men's Health", "https://www.menshealth.com/rss/all.xml/", default=True),
            SeedFeed("SELF", "https://www.self.com/feed/rss", default=True),
            SeedFeed(
                "Runner's World", "https://www.runnersworld.com/rss/all.xml/", default=True
            ),
            SeedFeed(
                "Muscle & Fitness", "https://www.muscleandfitness.com/feed/", default=True
            ),
            SeedFeed(
                "The Guardian Fitness", "https://www.theguardian.com/lifeandstyle/fitness/rss"
            ),
        ),
    ),
    SeedTopic(
        id="sports",
        label="Sports",
        icon="football",
        relevance_hint=(
            "Sports: results, match reports, transfers, tournaments, athletes and league news."
        ),
        feeds=(
            SeedFeed("BBC Sport", "https://feeds.bbci.co.uk/sport/rss.xml", default=True),
            SeedFeed(
                "The Guardian Sport", "https://www.theguardian.com/sport/rss", default=True
            ),
            SeedFeed("CBS Sports", "https://www.cbssports.com/rss/headlines/", default=True),
            SeedFeed("ESPN", "https://www.espn.com/espn/rss/news", default=True),
            SeedFeed("Sky Sports", "https://www.skysports.com/rss/12040"),
        ),
    ),
    SeedTopic(
        id="business",
        label="Business",
        icon="briefcase",
        relevance_hint=(
            "Business: companies, industries, economy, management and corporate strategy."
        ),
        feeds=(
            SeedFeed(
                "BBC Business", "https://feeds.bbci.co.uk/news/business/rss.xml", default=True
            ),
            SeedFeed(
                "The Guardian Business",
                "https://www.theguardian.com/uk/business/rss",
                default=True,
            ),
            SeedFeed("NPR Business", "https://feeds.npr.org/1006/rss.xml", default=True),
            SeedFeed("Fast Company", "https://www.fastcompany.com/latest/rss", default=True),
            SeedFeed("Forbes Business", "https://www.forbes.com/business/feed/"),
        ),
    ),
    SeedTopic(
        id="finance",
        label="Finance",
        icon="trending-up",
        relevance_hint=(
            "Finance: markets, investing, central banks, personal finance and economic data."
        ),
        feeds=(
            SeedFeed(
                "CNBC", "https://www.cnbc.com/id/10000664/device/rss/rss.html", default=True
            ),
            SeedFeed(
                "MarketWatch",
                "https://feeds.marketwatch.com/marketwatch/topstories/",
                default=True,
            ),
            SeedFeed(
                "Seeking Alpha", "https://seekingalpha.com/market_currents.xml", default=True
            ),
            SeedFeed(
                "The New York Times Business",
                "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml",
                default=True,
            ),
            SeedFeed("Benzinga", "https://www.benzinga.com/feed"),
        ),
    ),
    SeedTopic(
        id="world",
        label="World News",
        icon="globe",
        relevance_hint=(
            "World news: major international events, conflicts, diplomacy and global affairs."
        ),
        feeds=(
            SeedFeed("BBC World", "https://feeds.bbci.co.uk/news/world/rss.xml", default=True),
            SeedFeed("Al Jazeera", "https://www.aljazeera.com/xml/rss/all.xml", default=True),
            SeedFeed("NPR World", "https://feeds.npr.org/1001/rss.xml", default=True),
            SeedFeed(
                "The New York Times World",
                "https://rss.nytimes.com/services/xml/rss/nyt/World.xml",
                default=True,
            ),
            SeedFeed("France 24", "https://www.france24.com/en/rss"),
        ),
    ),
    SeedTopic(
        id="gaming",
        label="Gaming",
        icon="game-controller",
        relevance_hint=(
            "Gaming: video game releases, industry news, game design and esports. "
            "Reject deals and coupon posts."
        ),
        feeds=(
            SeedFeed("Polygon", "https://www.polygon.com/rss/index.xml", default=True),
            SeedFeed("GameSpot", "https://www.gamespot.com/feeds/news/", default=True),
            SeedFeed("IGN", "https://feeds.feedburner.com/ign/all", default=True),
            SeedFeed("Eurogamer", "https://www.eurogamer.net/feed", default=True),
            SeedFeed("PC Gamer", "https://www.pcgamer.com/rss/"),
        ),
    ),
    SeedTopic(
        id="movies",
        label="Movies & TV",
        icon="film",
        relevance_hint=(
            "Movies and TV: releases, reviews, industry news, casting and streaming."
        ),
        feeds=(
            SeedFeed("Variety", "https://variety.com/feed/", default=True),
            SeedFeed(
                "The Hollywood Reporter",
                "https://www.hollywoodreporter.com/feed/",
                default=True,
            ),
            SeedFeed("The Guardian Film", "https://www.theguardian.com/film/rss", default=True),
            SeedFeed("IndieWire", "https://www.indiewire.com/feed/", default=True),
            SeedFeed("Deadline", "https://deadline.com/feed/"),
        ),
    ),
    SeedTopic(
        id="music",
        label="Music",
        icon="musical-notes",
        relevance_hint="Music: releases, artists, albums, tours and the music industry.",
        feeds=(
            SeedFeed(
                "Rolling Stone Music",
                "https://www.rollingstone.com/music/feed/",
                default=True,
            ),
            SeedFeed(
                "The Guardian Music", "https://www.theguardian.com/music/rss", default=True
            ),
            SeedFeed(
                "Pitchfork", "https://pitchfork.com/feed/feed-news/rss", default=True
            ),
            SeedFeed("Stereogum", "https://www.stereogum.com/feed/", default=True),
            SeedFeed("Consequence", "https://consequence.net/feed/"),
        ),
    ),
)


async def seed_catalog(
    session: AsyncSession,
    *,
    topics_catalog: tuple[SeedTopic, ...] = CURATED_TOPICS,
) -> tuple[int, int]:
    """Idempotently upsert all curated topics and RSS sources in FK-safe order.

    Topics are flushed to the database before RSS sources are validated and
    inserted so PostgreSQL foreign key constraints are always satisfied within
    the same atomic transaction.

    Returns `(topics_upserted, feeds_upserted)`.
    """
    existing_topics = {
        t.id: t for t in (await session.execute(select(Topic))).scalars().all()
    }
    existing_sources = {
        s.url_hash: s for s in (await session.execute(select(RssSource))).scalars().all()
    }

    topics_count = 0
    seen_topic_ids: set[str] = set()

    # Pass 1: Upsert all curated topics first
    for sort_idx, topic_spec in enumerate(topics_catalog):
        if topic_spec.id in seen_topic_ids:
            raise ValueError(f"Duplicate topic id in catalog seed: '{topic_spec.id}'")
        seen_topic_ids.add(topic_spec.id)

        topic = existing_topics.get(topic_spec.id)
        if topic is None:
            topic = Topic(
                id=topic_spec.id,
                label=topic_spec.label,
                icon=topic_spec.icon,
                relevance_hint=topic_spec.relevance_hint,
                sort_order=sort_idx,
                is_active=True,
            )
            session.add(topic)
            existing_topics[topic_spec.id] = topic
        else:
            topic.label = topic_spec.label
            topic.icon = topic_spec.icon
            topic.relevance_hint = topic_spec.relevance_hint
            topic.sort_order = sort_idx
            topic.is_active = True
        topics_count += 1

    # Flush topics so parent rows exist in DB before inserting child rss_sources
    await session.flush()

    # Validate all referenced topic IDs exist in the topics table
    persisted_topic_ids = set((await session.execute(select(Topic.id))).scalars().all())
    missing_refs: list[str] = []
    for topic_spec in topics_catalog:
        if topic_spec.feeds and topic_spec.id not in persisted_topic_ids:
            missing_refs.append(topic_spec.id)
    if missing_refs:
        missing_str = ", ".join(sorted(set(missing_refs)))
        raise ValueError(
            f"Cannot seed RSS sources: referenced topic IDs do not exist in 'topics': {missing_str}"
        )

    # Pass 2: Upsert all curated RSS sources referencing verified topics
    feeds_count = 0
    for topic_spec in topics_catalog:
        for feed_spec in topic_spec.feeds:
            canon = canonicalize_url(feed_spec.url)
            u_hash = hash_url(canon)
            source = existing_sources.get(u_hash)
            if source is None:
                source = RssSource(
                    canonical_url=canon,
                    url_hash=u_hash,
                    title=feed_spec.name,
                    default_topic_id=topic_spec.id,
                    is_curated=True,
                    is_default_for_topic=feed_spec.default,
                    is_mixed_topic=feed_spec.mixed,
                )
                session.add(source)
                existing_sources[u_hash] = source
            else:
                source.title = feed_spec.name
                source.default_topic_id = topic_spec.id
                source.is_curated = True
                source.is_default_for_topic = feed_spec.default
                source.is_mixed_topic = feed_spec.mixed
            feeds_count += 1

    await session.commit()
    return topics_count, feeds_count


async def _main() -> None:
    logging.basicConfig(level=logging.INFO)
    async with AsyncSessionLocal() as session:
        t_count, f_count = await seed_catalog(session)
        logger.info("Seeded %d curated topics and %d RSS sources", t_count, f_count)
    await engine.dispose()


if __name__ == "__main__":
    asyncio.run(_main())

import type { SyncSubscriptionItem, TopicItem } from '../../types';
import { getFeedLogoUrl } from '../../utils/feedLogo';

export interface SidebarFeed {
  id: string;
  sourceId: string;
  name: string;
  unread: number;
  iconUrl?: string | null;
}

export interface SidebarSection {
  key: string;
  label: string;
  topicId: string | null;
  feeds: SidebarFeed[];
  unread: number;
}

/**
 * Builds the sidebar categories and feed hierarchy from local subscriptions,
 * topic metadata, per-subscription category overrides, and unread counts.
 */
export function buildSidebarSections(
  topics: TopicItem[],
  selectedTopicIds: string[],
  subscriptions: SyncSubscriptionItem[],
  unreadBySource: Record<string, number>,
  sourceUrlBySourceId?: Record<string, string>,
  categoryOverrides?: Record<string, string>
): SidebarSection[] {
  const enabledSubs = subscriptions.filter((s) => s.is_enabled && !s.deleted_at);
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const topicIdByLowerLabel = new Map(
    topics.map((t) => [t.label.toLowerCase(), t.id])
  );

  // Resolve each subscription's effective bucket: curated topicId OR custom category label
  const topicBuckets = new Map<string, { feeds: SidebarFeed[]; unread: number }>();
  const customCategoryMap = new Map<string, { feeds: SidebarFeed[]; unread: number }>();

  for (const sub of enabledSubs) {
    const unread = unreadBySource[sub.source_id] ?? 0;
    const feedItem: SidebarFeed = {
      id: sub.id,
      sourceId: sub.source_id,
      name: sub.custom_name || sub.title,
      unread,
      iconUrl: getFeedLogoUrl({
        iconUrl: sub.icon_url,
        url: sourceUrlBySourceId?.[sub.source_id],
      }),
    };

    const override = categoryOverrides?.[sub.id]?.trim();
    if (override) {
      const matchedTopicId = topicIdByLowerLabel.get(override.toLowerCase());
      if (matchedTopicId) {
        let bucket = topicBuckets.get(matchedTopicId);
        if (!bucket) {
          bucket = { feeds: [], unread: 0 };
          topicBuckets.set(matchedTopicId, bucket);
        }
        bucket.feeds.push(feedItem);
        bucket.unread += unread;
      } else {
        let group = customCategoryMap.get(override);
        if (!group) {
          group = { feeds: [], unread: 0 };
          customCategoryMap.set(override, group);
        }
        group.feeds.push(feedItem);
        group.unread += unread;
      }
      continue;
    }

    if (sub.default_topic_id) {
      let bucket = topicBuckets.get(sub.default_topic_id);
      if (!bucket) {
        bucket = { feeds: [], unread: 0 };
        topicBuckets.set(sub.default_topic_id, bucket);
      }
      bucket.feeds.push(feedItem);
      bucket.unread += unread;
    } else {
      let group = customCategoryMap.get('Default');
      if (!group) {
        group = { feeds: [], unread: 0 };
        customCategoryMap.set('Default', group);
      }
      group.feeds.push(feedItem);
      group.unread += unread;
    }
  }

  // Order curated topics by sort_order, then any extra topic IDs referenced by subscriptions
  const orderedTopicIds: string[] = [];
  const seenTopics = new Set<string>();
  const selectedSet = new Set(selectedTopicIds);
  const sortedTopics = [...topics].sort((a, b) => a.sort_order - b.sort_order);

  for (const topic of sortedTopics) {
    if (selectedSet.size === 0 || selectedSet.has(topic.id) || topicBuckets.has(topic.id)) {
      orderedTopicIds.push(topic.id);
      seenTopics.add(topic.id);
    }
  }
  for (const topicId of topicBuckets.keys()) {
    if (!seenTopics.has(topicId)) {
      orderedTopicIds.push(topicId);
      seenTopics.add(topicId);
    }
  }

  const sections: SidebarSection[] = [];

  for (const topicId of orderedTopicIds) {
    const bucket = topicBuckets.get(topicId);
    const topicFeeds = bucket?.feeds ?? [];
    const sectionUnread = bucket?.unread ?? 0;

    if (selectedSet.has(topicId) || topicFeeds.length > 0) {
      const topicMeta = topicById.get(topicId);
      const fallbackLabel = topicId
        .split(/[-_]/)
        .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
        .join(' ');

      sections.push({
        key: topicId,
        label: topicMeta?.label ?? fallbackLabel,
        topicId,
        feeds: topicFeeds,
        unread: sectionUnread,
      });
    }
  }

  const customCatNames = Array.from(customCategoryMap.keys()).sort((a, b) => {
    if (a === 'Default') return -1;
    if (b === 'Default') return 1;
    return a.localeCompare(b);
  });

  for (const cat of customCatNames) {
    const group = customCategoryMap.get(cat)!;
    if (group.feeds.length > 0) {
      sections.push({
        key: `custom-${cat.toLowerCase().replace(/\s+/g, '-')}`,
        label: cat,
        topicId: null,
        feeds: group.feeds,
        unread: group.unread,
      });
    }
  }

  return sections;
}

/**
 * Determines whether a section contains the currently active topic or source,
 * used to auto-expand the relevant section on drawer open.
 */
export function sectionHasActive(
  section: SidebarSection,
  activeTopicId: string | null,
  activeSourceId: string | null
): boolean {
  if (section.topicId !== null && section.topicId === activeTopicId) {
    return true;
  }
  if (activeSourceId !== null) {
    return section.feeds.some((f) => f.sourceId === activeSourceId);
  }
  return false;
}

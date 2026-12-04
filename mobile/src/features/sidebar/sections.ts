import type { SyncSubscriptionItem, TopicItem } from '../../types';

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
 * topic metadata, and per-source unread counts.
 */
export function buildSidebarSections(
  topics: TopicItem[],
  selectedTopicIds: string[],
  subscriptions: SyncSubscriptionItem[],
  unreadBySource: Record<string, number>
): SidebarSection[] {
  const enabledSubs = subscriptions.filter((s) => s.is_enabled && !s.deleted_at);
  const topicById = new Map(topics.map((t) => [t.id, t]));

  // Preserve topic sort order for selected topics; fall back to any topic referenced by subscriptions
  const orderedTopicIds: string[] = [];
  const seenTopics = new Set<string>();

  const selectedSet = new Set(selectedTopicIds);
  const sortedTopics = [...topics].sort((a, b) => a.sort_order - b.sort_order);

  for (const topic of sortedTopics) {
    if (selectedSet.size === 0 || selectedSet.has(topic.id)) {
      orderedTopicIds.push(topic.id);
      seenTopics.add(topic.id);
    }
  }

  for (const sub of enabledSubs) {
    if (sub.default_topic_id && !seenTopics.has(sub.default_topic_id)) {
      orderedTopicIds.push(sub.default_topic_id);
      seenTopics.add(sub.default_topic_id);
    }
  }

  const sections: SidebarSection[] = [];
  const placedSubIds = new Set<string>();

  for (const topicId of orderedTopicIds) {
    const topicFeeds: SidebarFeed[] = [];
    let sectionUnread = 0;

    for (const sub of enabledSubs) {
      if (sub.default_topic_id === topicId) {
        const unread = unreadBySource[sub.source_id] ?? 0;
        topicFeeds.push({
          id: sub.id,
          sourceId: sub.source_id,
          name: sub.custom_name || sub.title,
          unread,
          iconUrl: sub.icon_url,
        });
        sectionUnread += unread;
        placedSubIds.add(sub.id);
      }
    }

    // Show selected topics even if empty, plus any topic with active subscriptions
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

  // Group remaining custom/uncategorized subscriptions
  const customFeeds: SidebarFeed[] = [];
  let customUnread = 0;
  for (const sub of enabledSubs) {
    if (!placedSubIds.has(sub.id)) {
      const unread = unreadBySource[sub.source_id] ?? 0;
      customFeeds.push({
        id: sub.id,
        sourceId: sub.source_id,
        name: sub.custom_name || sub.title,
        unread,
        iconUrl: sub.icon_url,
      });
      customUnread += unread;
    }
  }

  if (customFeeds.length > 0) {
    sections.push({
      key: 'custom',
      label: 'Custom feeds',
      topicId: null,
      feeds: customFeeds,
      unread: customUnread,
    });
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

import type { TopicItem } from '../../types';

export const MAX_TOPICS = 10;

export const DEFAULT_TOPIC_IDS = ['ai', 'engineering', 'open-source'] as const;

export const DEFAULT_TOPICS: TopicItem[] = [
  { id: 'ai', label: 'AI', icon: 'sparkles', sort_order: 0, feed_count: 11 },
  { id: 'engineering', label: 'Engineering', icon: 'construct', sort_order: 1, feed_count: 9 },
  { id: 'open-source', label: 'Open Source', icon: 'git-branch', sort_order: 2, feed_count: 6 },
  { id: 'security', label: 'Security', icon: 'shield-checkmark', sort_order: 3, feed_count: 5 },
  { id: 'startups', label: 'Startups', icon: 'rocket', sort_order: 4, feed_count: 5 },
  { id: 'science', label: 'Science', icon: 'flask', sort_order: 5, feed_count: 5 },
  { id: 'space', label: 'Space', icon: 'planet', sort_order: 6, feed_count: 5 },
  { id: 'health', label: 'Health', icon: 'medkit', sort_order: 7, feed_count: 5 },
  { id: 'fitness', label: 'Fitness', icon: 'barbell', sort_order: 8, feed_count: 5 },
  { id: 'sports', label: 'Sports', icon: 'football', sort_order: 9, feed_count: 5 },
  { id: 'business', label: 'Business', icon: 'briefcase', sort_order: 10, feed_count: 5 },
  { id: 'finance', label: 'Finance', icon: 'trending-up', sort_order: 11, feed_count: 5 },
  { id: 'world', label: 'World News', icon: 'globe', sort_order: 12, feed_count: 5 },
  { id: 'gaming', label: 'Gaming', icon: 'game-controller', sort_order: 13, feed_count: 5 },
  { id: 'movies', label: 'Movies & TV', icon: 'film', sort_order: 14, feed_count: 5 },
  { id: 'music', label: 'Music', icon: 'musical-notes', sort_order: 15, feed_count: 5 },
];

export function toggleTopicSelection(
  selected: string[],
  id: string
): { selected: string[]; limitHit: boolean } {
  if (selected.includes(id)) {
    return { selected: selected.filter((t) => t !== id), limitHit: false };
  }
  if (selected.length >= MAX_TOPICS) {
    return { selected, limitHit: true };
  }
  return { selected: [...selected, id], limitHit: false };
}

export function resolveTopicLabels(ids: string[], catalog: TopicItem[] = DEFAULT_TOPICS): string[] {
  const wanted = new Set(ids);
  const matched = catalog.filter((t) => wanted.has(t.id)).map((t) => t.label);
  if (matched.length > 0) return matched;
  return DEFAULT_TOPICS.filter((t) =>
    (DEFAULT_TOPIC_IDS as readonly string[]).includes(t.id)
  ).map((t) => t.label);
}

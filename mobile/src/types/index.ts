export interface UserProfile {
  id: string;
  email: string;
  display_name: string | null;
  avatar_url: string | null;
  onboarding_completed: boolean;
  auto_sync_on_start: boolean;
  retention_days: number;
  selected_topics: string[];
  subscription_count: number;
}

export interface TopicItem {
  id: string;
  label: string;
  icon: string;
  sort_order: number;
  feed_count: number;
}

export interface FeedSource {
  id: string;
  canonical_url: string;
  title: string;
  site_url: string | null;
  icon_url: string | null;
  default_topic_id: string | null;
  is_curated: boolean;
  is_default_for_topic: boolean;
  status: 'active' | 'degraded' | 'paused' | 'invalid';
}

export interface SubscriptionItem {
  subscription_id: string;
  source: FeedSource;
  custom_name: string | null;
  is_enabled: boolean;
}

export interface Article {
  id: string;
  source_id: string;
  source_name: string;
  title: string;
  canonical_url: string;
  author?: string | null;
  published_at: string;
  image_url: string | null;
  category: string | null;
  bullet_summary: string[];
  significance: string;
  is_read: boolean;
  is_bookmarked: boolean;
  updated_at: string;
  raw_excerpt?: string | null;
  feed_tags?: string[];
}

export interface SyncSubscriptionItem {
  id: string;
  source_id: string;
  title: string;
  custom_name: string | null;
  icon_url: string | null;
  default_topic_id: string | null;
  is_enabled: boolean;
  status: string;
  deleted_at: string | null;
  updated_at: string;
}

export interface SyncArticleItem {
  id: string;
  source_id: string;
  source_name: string;
  title: string;
  canonical_url: string;
  published_at: string;
  image_url: string | null;
  category: string | null;
  bullet_summary: string[];
  significance: string;
  updated_at: string;
}

export interface SyncArticleStateItem {
  article_id: string;
  is_read: boolean;
  is_bookmarked: boolean;
  updated_at: string;
}

export interface SyncProcessingStatus {
  is_processing: boolean;
  pending_feeds: number;
  pending_articles: number;
}

export interface SyncResponse {
  server_time: string;
  has_more: boolean;
  next_cursor: string | null;
  subscriptions: SyncSubscriptionItem[];
  articles: SyncArticleItem[];
  article_states: SyncArticleStateItem[];
  processing?: SyncProcessingStatus;
}

export interface RefreshSyncResponse {
  queued_feeds: number;
  is_processing: boolean;
  rate_limited?: boolean;
}

export interface CustomCategory {
  id: string;
  name: string;
  created_at: string;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

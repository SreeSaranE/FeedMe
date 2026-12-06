import { supabase } from '../auth/supabase';
import type {
  ApiErrorEnvelope,
  Article,
  RefreshSyncResponse,
  SubscriptionItem,
  SyncResponse,
  TopicItem,
  UserProfile,
} from '../types';

const RAW_API_BASE_URL = (process.env.EXPO_PUBLIC_API_BASE_URL ?? '').trim().replace(/\/+$/, '');
const API_BASE_URL = RAW_API_BASE_URL || (__DEV__ ? 'http://localhost:8000' : '');

function assertApiBaseUrl(): string {
  if (!API_BASE_URL) {
    throw new ApiError(
      0,
      'MISCONFIGURED_API',
      'App is missing EXPO_PUBLIC_API_BASE_URL configuration.'
    );
  }
  if (!__DEV__ && !API_BASE_URL.startsWith('https://')) {
    throw new ApiError(
      0,
      'INSECURE_API_URL',
      'Production builds require an HTTPS EXPO_PUBLIC_API_BASE_URL.'
    );
  }
  return API_BASE_URL;
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function getAccessToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

interface RefreshResult {
  token: string | null;
  unrecoverable: boolean;
}

let inFlightRefresh: Promise<RefreshResult> | null = null;
let onUnauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorizedHandler = handler;
}

async function refreshAccessTokenOnce(): Promise<RefreshResult> {
  if (!inFlightRefresh) {
    inFlightRefresh = supabase.auth
      .refreshSession()
      .then(({ data, error }) => {
        const token = data.session?.access_token ?? null;
        if (token) {
          return { token, unrecoverable: false };
        }
        const status = typeof error?.status === 'number' ? error.status : 0;
        const unrecoverable = status === 400 || status === 401 || status === 403;
        return { token: null, unrecoverable };
      })
      .catch(() => ({ token: null, unrecoverable: false }))
      .finally(() => {
        inFlightRefresh = null;
      });
  }
  return inFlightRefresh;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  headers?: Record<string, string>;
  rawText?: boolean;
}

async function request<T>(path: string, options: RequestOptions = {}, retried = false): Promise<T> {
  const baseUrl = assertApiBaseUrl();
  const { method = 'GET', body, timeoutMs = 30_000, headers = {}, rawText = false } = options;

  const token = await getAccessToken();
  const reqHeaders: Record<string, string> = {
    Accept: rawText ? 'application/xml, text/plain' : 'application/json',
    ...headers,
  };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw new ApiError(408, 'TIMEOUT', 'Request timed out. The server may be waking up.');
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'Network request failed. Check your connection.');
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401 && token) {
    if (!retried) {
      const { token: refreshedToken, unrecoverable } = await refreshAccessTokenOnce();
      if (refreshedToken) {
        return request<T>(path, options, true);
      }
      if (unrecoverable) {
        onUnauthorizedHandler?.();
      }
    } else {
      onUnauthorizedHandler?.();
    }
  }

  if (!response.ok) {
    let code = 'HTTP_ERROR';
    let message = `Request failed with status ${response.status}`;
    let details: Record<string, unknown> | undefined;
    try {
      const parsed = (await response.json()) as Partial<ApiErrorEnvelope>;
      if (parsed.error) {
        code = parsed.error.code || code;
        message = parsed.error.message || message;
        details = parsed.error.details;
        if (
          response.status === 429 &&
          typeof details?.retry_after_seconds === 'number' &&
          details.retry_after_seconds > 0
        ) {
          const secs = Math.ceil(details.retry_after_seconds);
          message = `Too many requests. Please try again in ${secs}s.`;
        } else if (
          response.status === 422 &&
          Array.isArray(details?.errors) &&
          details.errors.length > 0
        ) {
          const first = details.errors[0] as { msg?: unknown } | undefined;
          if (typeof first?.msg === 'string' && first.msg.trim()) {
            message = first.msg.trim();
          }
        }
      }
    } catch {
      // Non-JSON error body
    }
    throw new ApiError(response.status, code, message, details);
  }

  if (response.status === 204 || response.status === 205) {
    return undefined as T;
  }
  if (rawText) {
    return (await response.text()) as T;
  }
  const text = await response.text();
  if (!text.trim()) {
    return undefined as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(
      response.status,
      'INVALID_JSON',
      'Received an unexpected response from the server.'
    );
  }
}

export interface ArticleStateUpdate {
  article_id: string;
  is_read?: boolean;
  is_bookmarked?: boolean;
  client_updated_at?: string;
}

export const apiClient = {
  getMe: () => request<UserProfile>('/api/v1/me', { timeoutMs: 65_000 }),

  updateMe: (patch: {
    display_name?: string | null;
    onboarding_completed?: boolean;
    auto_sync_on_start?: boolean;
    retention_days?: number;
  }) => request<UserProfile>('/api/v1/me', { method: 'PATCH', body: patch }),

  deleteMe: () =>
    request<{ status: string }>('/api/v1/me', { method: 'DELETE', timeoutMs: 65_000 }),

  listTopics: () => request<TopicItem[]>('/api/v1/topics'),

  replaceMyTopics: (topicIds: string[], autoSubscribeDefaults = true) =>
    request<{ selected_topics: string[]; added_subscriptions: number; queued_feeds?: number }>(
      '/api/v1/me/topics',
      {
        method: 'PUT',
        body: {
          topic_ids: topicIds,
          auto_subscribe_defaults: autoSubscribeDefaults,
        },
      }
    ),

  listSubscriptions: () => request<SubscriptionItem[]>('/api/v1/subscriptions'),

  addCustomFeed: (url: string, customName?: string) =>
    request<SubscriptionItem>('/api/v1/feeds/custom', {
      method: 'POST',
      body: { url, custom_name: customName || undefined },
      timeoutMs: 65_000,
    }),

  updateSubscription: (
    subscriptionId: string,
    patch: { is_enabled?: boolean; custom_name?: string | null }
  ) =>
    request<SubscriptionItem>(`/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'PATCH',
      body: patch,
    }),

  deleteSubscription: (subscriptionId: string) =>
    request<{ status: string }>(`/api/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      method: 'DELETE',
    }),

  importOpml: (opmlXml: string) =>
    request<{ added: number; skipped: number; invalid: string[] }>(
      '/api/v1/subscriptions/import-opml',
      {
        method: 'POST',
        body: { opml_xml: opmlXml },
        timeoutMs: 65_000,
      }
    ),

  exportOpml: () => request<string>('/api/v1/subscriptions/export-opml', { rawText: true }),

  getArticle: (articleId: string) =>
    request<Article>(`/api/v1/articles/${encodeURIComponent(articleId)}`),

  batchArticleStates: (updates: ArticleStateUpdate[], idempotencyKey?: string) =>
    request<{ applied: number; server_time: string }>('/api/v1/article-states/batch', {
      method: 'POST',
      body: { updates },
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
    }),

  syncDelta: (params?: { since?: string; cursor?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.since) qs.set('since', params.since);
    if (params?.cursor) qs.set('cursor', params.cursor);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<SyncResponse>(`/api/v1/sync${suffix}`, { timeoutMs: 65_000 });
  },

  refreshSync: () =>
    request<RefreshSyncResponse>('/api/v1/sync/refresh', {
      method: 'POST',
      timeoutMs: 30_000,
    }),
};

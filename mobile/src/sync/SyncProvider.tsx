import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useQueryClient } from '@tanstack/react-query';

import { useAuth } from '../auth/AuthContext';
import {
  applyLocalArticleState,
  deleteOutboxIds,
  getSyncMeta,
  pruneOldLocalArticles,
  readOutbox,
  setSyncMeta,
  upsertSyncDelta,
} from '../db/database';
import type { Article, SyncArticleStateItem, SyncProcessingStatus } from '../types';
import { ApiError, apiClient, type ArticleStateUpdate } from './apiClient';

const IDLE_PROCESSING: SyncProcessingStatus = {
  is_processing: false,
  pending_feeds: 0,
  pending_articles: 0,
};

interface SyncContextValue {
  isSyncing: boolean;
  isOffline: boolean;
  lastSyncedAt: string | null;
  syncError: string | null;
  syncNotice: string | null;
  processingStatus: SyncProcessingStatus;
  syncNow: () => Promise<void>;
  refreshAndSync: () => Promise<void>;
  markArticleState: (
    articleId: string,
    patch: { is_read?: boolean; is_bookmarked?: boolean }
  ) => Promise<void>;
}

interface SyncRunOutcome {
  articlesReceived: number;
  isProcessing: boolean;
  failed: boolean;
}

const SyncContext = createContext<SyncContextValue | null>(null);

const FOREGROUND_SYNC_THROTTLE_MS = 60_000;
const MAX_DELTA_PAGES_PER_SYNC = 50;
const POLL_INTERVALS_MS = [4_000, 5_000, 6_000, 8_000, 10_000];
const MAX_POLL_DURATION_MS = 120_000;
const ACTIVE_POLL_CURSOR_OVERLAP_MS = 3_000;
const SYNC_NOTICE_DURATION_MS = 3_000;

function withCursorOverlap(isoCursor: string | undefined, overlapMs: number): string | undefined {
  if (!isoCursor || overlapMs <= 0) return isoCursor;
  const parsed = Date.parse(isoCursor);
  if (Number.isNaN(parsed)) return isoCursor;
  return new Date(Math.max(0, parsed - overlapMs)).toISOString();
}

function isPermanentClientError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408 && err.status !== 429;
}

function buildBatchIdempotencyKey(keys: string[]): string {
  if (keys.length === 1) return keys[0];
  const joined = keys.join(',');
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193) >>> 0;
  }
  return `batch-${keys.length}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export const SyncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { session, profile } = useAuth();
  const userId = session?.user?.id ?? null;
  const queryClient = useQueryClient();

  const [isSyncing, setIsSyncing] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [processingStatus, setProcessingStatus] = useState<SyncProcessingStatus>(IDLE_PROCESSING);
  const [prevUserId, setPrevUserId] = useState<string | null>(userId);

  if (userId !== prevUserId) {
    setPrevUserId(userId);
    setLastSyncedAt(null);
    setSyncError(null);
    setSyncNotice(null);
    setProcessingStatus(IDLE_PROCESSING);
  }

  const inFlightRef = useRef(false);
  const syncQueuedRef = useRef(false);
  const queuedSyncWaitersRef = useRef<((outcome: SyncRunOutcome) => void)[]>([]);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const outboxInFlightRef = useRef(false);
  const outboxQueuedRef = useRef(false);
  const lastAttemptRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoSyncOnStartRef = useRef(profile?.auto_sync_on_start ?? true);
  const retentionDaysRef = useRef(profile?.retention_days ?? 30);
  const activeUserIdRef = useRef<string | null>(userId);

  useEffect(() => {
    activeUserIdRef.current = userId;
  }, [userId]);

  useEffect(() => {
    if (profile) {
      autoSyncOnStartRef.current = profile.auto_sync_on_start;
      retentionDaysRef.current = profile.retention_days;
      setSyncMeta('auto_sync_on_start', profile.auto_sync_on_start ? 'true' : 'false').catch(
        () => undefined
      );
    }
  }, [profile]);

  const appStateRef = useRef<AppStateStatus>(
    (AppState.currentState as AppStateStatus | null | undefined) ?? 'active'
  );
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollStartedAtRef = useRef<number | null>(null);
  const pollAttemptRef = useRef(0);
  const runSyncRef = useRef<(opts?: { silent?: boolean }) => Promise<SyncRunOutcome>>(async () => ({
    articlesReceived: 0,
    isProcessing: false,
    failed: false,
  }));

  const clearNotice = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setSyncNotice(null);
  }, []);

  const showNotice = useCallback((message: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    setSyncNotice(message);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setSyncNotice(null);
    }, SYNC_NOTICE_DURATION_MS);
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollStartedAtRef.current = null;
    pollAttemptRef.current = 0;
  }, []);

  const scheduleNextPoll = useCallback(() => {
    if (appStateRef.current !== 'active') {
      stopPolling();
      return;
    }
    const now = Date.now();
    if (pollStartedAtRef.current === null) {
      pollStartedAtRef.current = now;
      pollAttemptRef.current = 0;
    }
    if (now - pollStartedAtRef.current >= MAX_POLL_DURATION_MS) {
      stopPolling();
      return;
    }

    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
    }
    const delay =
      POLL_INTERVALS_MS[Math.min(pollAttemptRef.current, POLL_INTERVALS_MS.length - 1)];
    pollAttemptRef.current += 1;

    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      void runSyncRef.current({ silent: true });
    }, delay);
  }, [stopPolling]);

  const flushOutbox = useCallback(async () => {
    if (outboxInFlightRef.current) {
      outboxQueuedRef.current = true;
      return;
    }

    outboxInFlightRef.current = true;
    try {
      do {
        outboxQueuedRef.current = false;
        while (true) {
          const rows = await readOutbox(50);
          if (rows.length === 0) break;

          const updates: ArticleStateUpdate[] = rows.map((row) => ({
            article_id: row.article_id,
            ...(row.is_read !== null ? { is_read: row.is_read === 1 } : {}),
            ...(row.is_bookmarked !== null ? { is_bookmarked: row.is_bookmarked === 1 } : {}),
            client_updated_at: row.client_updated_at,
          }));

          const batchKey = buildBatchIdempotencyKey(rows.map((r) => r.idempotency_key));

          try {
            await apiClient.batchArticleStates(updates, batchKey);
            await deleteOutboxIds(rows.map((r) => r.id));
          } catch (err) {
            if (isPermanentClientError(err)) {
              if (rows.length === 1) {
                // Drop permanently invalid single 4xx row so delta sync is never wedged
                await deleteOutboxIds([rows[0].id]);
                continue;
              }
              // Isolate which row(s) caused the 4xx instead of dropping valid entries in the batch
              for (let i = 0; i < rows.length; i += 1) {
                try {
                  await apiClient.batchArticleStates(
                    [updates[i]],
                    `${rows[i].idempotency_key}-single`
                  );
                  await deleteOutboxIds([rows[i].id]);
                } catch (singleErr) {
                  if (isPermanentClientError(singleErr)) {
                    await deleteOutboxIds([rows[i].id]);
                    continue;
                  }
                  throw singleErr;
                }
              }
              continue;
            }
            throw err;
          }
        }
      } while (outboxQueuedRef.current);
    } finally {
      outboxInFlightRef.current = false;
    }
  }, []);

  const runSync = useCallback(
    async (opts?: { silent?: boolean }): Promise<SyncRunOutcome> => {
      if (!userId) {
        return { articlesReceived: 0, isProcessing: false, failed: false };
      }
      if (inFlightRef.current) {
        // Queue explicit syncs so mutations (e.g. topic save) are never dropped during a silent poll
        if (!opts?.silent) {
          syncQueuedRef.current = true;
          return new Promise<SyncRunOutcome>((resolve) => {
            queuedSyncWaitersRef.current.push(resolve);
          });
        }
        return { articlesReceived: 0, isProcessing: false, failed: false };
      }

      const net = await NetInfo.fetch();
      if (net.isConnected === false) {
        setIsOffline(true);
        stopPolling();
        return { articlesReceived: 0, isProcessing: false, failed: true };
      }

      setIsOffline(false);
      inFlightRef.current = true;
      lastAttemptRef.current = Date.now();
      if (!opts?.silent) {
        clearNotice();
        setIsSyncing(true);
      }
      setSyncError(null);

      const syncUserId = userId;
      let latestProcessing: SyncProcessingStatus = IDLE_PROCESSING;
      let totalArticlesReceived = 0;
      let totalSubscriptionsReceived = 0;

      try {
        await flushOutbox();
        if (activeUserIdRef.current !== syncUserId) {
          return { articlesReceived: 0, isProcessing: false, failed: false };
        }

        const rawSince = (await getSyncMeta('last_sync_cursor')) ?? undefined;
        // Apply small overlap during active ingestion polls to avoid MVCC commit-visibility gaps
        const since = opts?.silent
          ? withCursorOverlap(rawSince, ACTIVE_POLL_CURSOR_OVERLAP_MS)
          : rawSince;
        let cursor: string | undefined;
        let syncAnchorTime: string | null = null;
        const collectedArticleStates: SyncArticleStateItem[] = [];

        for (let page = 0; page < MAX_DELTA_PAGES_PER_SYNC; page += 1) {
          const delta = await apiClient.syncDelta({ since, cursor, limit: 50 });
          if (activeUserIdRef.current !== syncUserId) {
            return { articlesReceived: 0, isProcessing: false, failed: false };
          }
          totalArticlesReceived += delta.articles.length;
          totalSubscriptionsReceived += delta.subscriptions.length;
          if (syncAnchorTime === null) {
            syncAnchorTime = delta.server_time;
          }
          if (page === 0 && delta.processing) {
            latestProcessing = delta.processing;
          }
          if (delta.article_states.length > 0) {
            collectedArticleStates.push(...delta.article_states);
          }
          const reachedEnd = !delta.has_more || !delta.next_cursor;
          const isLastPage = reachedEnd || page === MAX_DELTA_PAGES_PER_SYNC - 1;
          await upsertSyncDelta(
            isLastPage
              ? {
                  ...delta,
                  server_time: syncAnchorTime ?? delta.server_time,
                  article_states: collectedArticleStates,
                }
              : {
                  ...delta,
                  article_states: [],
                },
            reachedEnd
          );
          if (isLastPage) break;
          cursor = delta.next_cursor ?? undefined;
        }

        if (activeUserIdRef.current !== syncUserId) {
          return { articlesReceived: 0, isProcessing: false, failed: false };
        }

        if (syncAnchorTime) {
          setLastSyncedAt(syncAnchorTime);
        }

        if (!opts?.silent) {
          await pruneOldLocalArticles(retentionDaysRef.current).catch(() => undefined);
        }

        setProcessingStatus(latestProcessing);

        queryClient.invalidateQueries({ queryKey: ['local-articles'] });
        queryClient.invalidateQueries({ queryKey: ['local-article'] });
        queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
        queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });
        if (!opts?.silent || totalSubscriptionsReceived > 0) {
          queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
        }

        if (latestProcessing.is_processing) {
          scheduleNextPoll();
        } else {
          stopPolling();
        }

        return {
          articlesReceived: totalArticlesReceived,
          isProcessing: latestProcessing.is_processing,
          failed: false,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Sync failed.';
        setSyncError(msg);
        stopPolling();
        return {
          articlesReceived: totalArticlesReceived,
          isProcessing: false,
          failed: true,
        };
      } finally {
        inFlightRef.current = false;
        if (!opts?.silent) {
          setIsSyncing(false);
        }
        if (syncQueuedRef.current) {
          syncQueuedRef.current = false;
          const waiters = queuedSyncWaitersRef.current.splice(0);
          void runSyncRef.current({ silent: false }).then((followUpOutcome) => {
            for (const resolve of waiters) {
              resolve(followUpOutcome);
            }
          });
        }
      }
    },
    [userId, flushOutbox, queryClient, scheduleNextPoll, stopPolling, clearNotice]
  );

  useEffect(() => {
    runSyncRef.current = runSync;
  }, [runSync]);

  const syncNow = useCallback(async () => {
    // Explicit sync resets any prior poll window so newly queued work can poll cleanly
    stopPolling();
    await runSync({ silent: false });
  }, [runSync, stopPolling]);

  const refreshAndSync = useCallback(async () => {
    if (!userId) return;
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }
    const task = (async () => {
      const net = await NetInfo.fetch();
      if (net.isConnected === false) {
        setIsOffline(true);
        stopPolling();
        return;
      }
      clearNotice();
      setIsSyncing(true);
      let queuedFeeds = 0;
      let refreshProcessing = false;
      try {
        try {
          const res = await apiClient.refreshSync();
          queuedFeeds = res.queued_feeds;
          refreshProcessing = res.is_processing;
        } catch {
          // Fall through to delta sync even if refresh trigger fails or is rate-limited
        }
        stopPolling();
        const outcome = await runSync({ silent: false });
        if (
          !outcome.failed &&
          !outcome.isProcessing &&
          !refreshProcessing &&
          queuedFeeds === 0 &&
          outcome.articlesReceived === 0
        ) {
          showNotice('All feeds are up to date');
        }
      } finally {
        if (!inFlightRef.current) {
          setIsSyncing(false);
        }
      }
    })();
    refreshInFlightRef.current = task;
    try {
      await task;
    } finally {
      if (refreshInFlightRef.current === task) {
        refreshInFlightRef.current = null;
      }
    }
  }, [userId, runSync, stopPolling, clearNotice, showNotice]);

  const markArticleState = useCallback(
    async (articleId: string, patch: { is_read?: boolean; is_bookmarked?: boolean }) => {
      await applyLocalArticleState(articleId, patch);
      queryClient.setQueryData<Article | null>(['local-article', articleId], (prev) =>
        prev ? { ...prev, ...patch } : prev
      );
      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });

      const net = await NetInfo.fetch();
      if (net.isConnected !== false) {
        flushOutbox().catch(() => undefined);
      }
    },
    [flushOutbox, queryClient]
  );

  // Trigger initial sync when authenticated user changes (not on hourly JWT refreshes)
  useEffect(() => {
    if (!userId) {
      stopPolling();
      return;
    }
    let active = true;
    Promise.all([getSyncMeta('last_sync_cursor'), getSyncMeta('auto_sync_on_start')])
      .then(([cursor, cachedAutoSync]) => {
        if (!active) return;
        setLastSyncedAt(cursor ?? null);
        setSyncError(null);
        const shouldAutoSync =
          cachedAutoSync !== null ? cachedAutoSync === 'true' : autoSyncOnStartRef.current;
        if (shouldAutoSync) {
          return syncNow();
        }
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stopPolling();
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, [userId, syncNow, stopPolling]);

  // Listen to NetInfo reconnect transitions
  useEffect(() => {
    let wasOffline = false;
    const unsubscribe = NetInfo.addEventListener((state) => {
      const offline = state.isConnected === false;
      setIsOffline(offline);
      if (offline) {
        stopPolling();
      } else if (wasOffline && userId) {
        syncNow().catch(() => undefined);
      }
      wasOffline = offline;
    });
    return () => unsubscribe();
  }, [userId, syncNow, stopPolling]);

  // Trigger throttled delta sync on foreground resume; pause polling in background
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      appStateRef.current = nextState;
      if (nextState !== 'active') {
        stopPolling();
        return;
      }
      if (
        userId &&
        Date.now() - lastAttemptRef.current >= FOREGROUND_SYNC_THROTTLE_MS
      ) {
        syncNow().catch(() => undefined);
      }
    });
    return () => sub.remove();
  }, [userId, syncNow, stopPolling]);

  const effectiveProcessingStatus = userId ? processingStatus : IDLE_PROCESSING;
  const effectiveSyncNotice = userId ? syncNotice : null;
  const effectiveLastSyncedAt = userId ? lastSyncedAt : null;
  const effectiveSyncError = userId ? syncError : null;

  const value = useMemo<SyncContextValue>(
    () => ({
      isSyncing,
      isOffline,
      lastSyncedAt: effectiveLastSyncedAt,
      syncError: effectiveSyncError,
      syncNotice: effectiveSyncNotice,
      processingStatus: effectiveProcessingStatus,
      syncNow,
      refreshAndSync,
      markArticleState,
    }),
    [
      isSyncing,
      isOffline,
      effectiveLastSyncedAt,
      effectiveSyncError,
      effectiveSyncNotice,
      effectiveProcessingStatus,
      syncNow,
      refreshAndSync,
      markArticleState,
    ]
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
};

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used inside SyncProvider');
  return ctx;
}

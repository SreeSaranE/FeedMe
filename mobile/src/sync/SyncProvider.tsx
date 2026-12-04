import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useQueryClient } from '@tanstack/react-query';

import { useAuth } from '../auth/AuthContext';
import {
  applyLocalArticleState,
  deleteOutboxIds,
  getSyncMeta,
  readOutbox,
  upsertSyncDelta,
} from '../db/database';
import type { SyncProcessingStatus } from '../types';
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

export const SyncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { session } = useAuth();
  const queryClient = useQueryClient();

  const [isSyncing, setIsSyncing] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [processingStatus, setProcessingStatus] = useState<SyncProcessingStatus>(IDLE_PROCESSING);

  const inFlightRef = useRef(false);
  const syncQueuedRef = useRef(false);
  const outboxInFlightRef = useRef(false);
  const outboxQueuedRef = useRef(false);
  const lastAttemptRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

          try {
            await apiClient.batchArticleStates(updates, rows[0].idempotency_key);
            await deleteOutboxIds(rows.map((r) => r.id));
          } catch (err) {
            if (isPermanentClientError(err)) {
              // Drop permanently invalid 4xx batch so delta sync is never wedged
              await deleteOutboxIds(rows.map((r) => r.id));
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
      if (!session) {
        return { articlesReceived: 0, isProcessing: false, failed: false };
      }
      if (inFlightRef.current) {
        // Queue explicit syncs so mutations (e.g. topic save) are never dropped during a silent poll
        if (!opts?.silent) {
          syncQueuedRef.current = true;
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

      let latestProcessing: SyncProcessingStatus = IDLE_PROCESSING;
      let totalArticlesReceived = 0;

      try {
        await flushOutbox();

        const rawSince = (await getSyncMeta('last_sync_cursor')) ?? undefined;
        // Apply small overlap during active ingestion polls to avoid MVCC commit-visibility gaps
        const since = opts?.silent
          ? withCursorOverlap(rawSince, ACTIVE_POLL_CURSOR_OVERLAP_MS)
          : rawSince;
        let cursor: string | undefined;
        let syncAnchorTime: string | null = null;

        for (let page = 0; page < MAX_DELTA_PAGES_PER_SYNC; page += 1) {
          const delta = await apiClient.syncDelta({ since, cursor, limit: 50 });
          totalArticlesReceived += delta.articles.length;
          if (syncAnchorTime === null) {
            syncAnchorTime = delta.server_time;
          }
          if (delta.processing) {
            latestProcessing = delta.processing;
          }
          const isLastPage =
            !delta.has_more || !delta.next_cursor || page === MAX_DELTA_PAGES_PER_SYNC - 1;
          await upsertSyncDelta(
            isLastPage && syncAnchorTime ? { ...delta, server_time: syncAnchorTime } : delta,
            isLastPage
          );
          if (isLastPage) break;
          cursor = delta.next_cursor ?? undefined;
        }

        if (syncAnchorTime) {
          setLastSyncedAt(syncAnchorTime);
        }

        setProcessingStatus(latestProcessing);

        queryClient.invalidateQueries({ queryKey: ['local-articles'] });
        queryClient.invalidateQueries({ queryKey: ['local-article'] });
        queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
        queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });
        queryClient.invalidateQueries({ queryKey: ['subscriptions'] });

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
          void runSyncRef.current({ silent: false });
        }
      }
    },
    [session, flushOutbox, queryClient, scheduleNextPoll, stopPolling, clearNotice]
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
    if (!session) return;
    const net = await NetInfo.fetch();
    if (net.isConnected === false) {
      setIsOffline(true);
      stopPolling();
      return;
    }
    clearNotice();
    let queuedFeeds = 0;
    let refreshProcessing = false;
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
  }, [session, runSync, stopPolling, clearNotice, showNotice]);

  const markArticleState = useCallback(
    async (articleId: string, patch: { is_read?: boolean; is_bookmarked?: boolean }) => {
      await applyLocalArticleState(articleId, patch);
      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      queryClient.invalidateQueries({ queryKey: ['local-article', articleId] });
      queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });

      const net = await NetInfo.fetch();
      if (net.isConnected !== false) {
        flushOutbox().catch(() => undefined);
      }
    },
    [flushOutbox, queryClient]
  );

  // Trigger initial sync when authenticated
  useEffect(() => {
    if (!session) {
      stopPolling();
      return;
    }
    let active = true;
    getSyncMeta('last_sync_cursor')
      .then((cursor) => {
        if (!active) return;
        if (cursor) setLastSyncedAt(cursor);
        return syncNow();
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
  }, [session, syncNow, stopPolling]);

  // Listen to NetInfo reconnect transitions
  useEffect(() => {
    let wasOffline = false;
    const unsubscribe = NetInfo.addEventListener((state) => {
      const offline = state.isConnected === false;
      setIsOffline(offline);
      if (offline) {
        stopPolling();
      } else if (wasOffline && session) {
        syncNow().catch(() => undefined);
      }
      wasOffline = offline;
    });
    return () => unsubscribe();
  }, [session, syncNow, stopPolling]);

  // Trigger throttled delta sync on foreground resume; pause polling in background
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      appStateRef.current = nextState;
      if (nextState !== 'active') {
        stopPolling();
        return;
      }
      if (
        session &&
        Date.now() - lastAttemptRef.current >= FOREGROUND_SYNC_THROTTLE_MS
      ) {
        syncNow().catch(() => undefined);
      }
    });
    return () => sub.remove();
  }, [session, syncNow, stopPolling]);

  const effectiveProcessingStatus = session ? processingStatus : IDLE_PROCESSING;
  const effectiveSyncNotice = session ? syncNotice : null;

  const value = useMemo<SyncContextValue>(
    () => ({
      isSyncing,
      isOffline,
      lastSyncedAt,
      syncError,
      syncNotice: effectiveSyncNotice,
      processingStatus: effectiveProcessingStatus,
      syncNow,
      refreshAndSync,
      markArticleState,
    }),
    [
      isSyncing,
      isOffline,
      lastSyncedAt,
      syncError,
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

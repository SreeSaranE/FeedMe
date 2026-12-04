import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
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
import { ApiError, apiClient, type ArticleStateUpdate } from './apiClient';

interface SyncContextValue {
  isSyncing: boolean;
  isOffline: boolean;
  lastSyncedAt: string | null;
  syncError: string | null;
  syncNow: () => Promise<void>;
  markArticleState: (
    articleId: string,
    patch: { is_read?: boolean; is_bookmarked?: boolean }
  ) => Promise<void>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

const FOREGROUND_SYNC_THROTTLE_MS = 60_000;
const MAX_DELTA_PAGES_PER_SYNC = 50;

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

  const inFlightRef = useRef(false);
  const outboxInFlightRef = useRef(false);
  const outboxQueuedRef = useRef(false);
  const lastAttemptRef = useRef(0);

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

  const syncNow = useCallback(async () => {
    if (!session || inFlightRef.current) return;

    const net = await NetInfo.fetch();
    if (net.isConnected === false) {
      setIsOffline(true);
      return;
    }

    setIsOffline(false);
    inFlightRef.current = true;
    lastAttemptRef.current = Date.now();
    setIsSyncing(true);
    setSyncError(null);

    try {
      await flushOutbox();

      const since = (await getSyncMeta('last_sync_cursor')) ?? undefined;
      let cursor: string | undefined;
      let syncAnchorTime: string | null = null;

      for (let page = 0; page < MAX_DELTA_PAGES_PER_SYNC; page += 1) {
        const delta = await apiClient.syncDelta({ since, cursor, limit: 50 });
        if (syncAnchorTime === null) {
          syncAnchorTime = delta.server_time;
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

      queryClient.invalidateQueries({ queryKey: ['local-articles'] });
      queryClient.invalidateQueries({ queryKey: ['local-article'] });
      queryClient.invalidateQueries({ queryKey: ['local-subscriptions'] });
      queryClient.invalidateQueries({ queryKey: ['local-unread-counts'] });
      queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed.';
      setSyncError(msg);
    } finally {
      inFlightRef.current = false;
      setIsSyncing(false);
    }
  }, [session, flushOutbox, queryClient]);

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
    if (!session) return;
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
    };
  }, [session, syncNow]);

  // Listen to NetInfo reconnect transitions
  useEffect(() => {
    let wasOffline = false;
    const unsubscribe = NetInfo.addEventListener((state) => {
      const offline = state.isConnected === false;
      setIsOffline(offline);
      if (wasOffline && !offline && session) {
        syncNow().catch(() => undefined);
      }
      wasOffline = offline;
    });
    return () => unsubscribe();
  }, [session, syncNow]);

  // Trigger throttled delta sync on foreground resume
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (
        nextState === 'active' &&
        session &&
        Date.now() - lastAttemptRef.current >= FOREGROUND_SYNC_THROTTLE_MS
      ) {
        syncNow().catch(() => undefined);
      }
    });
    return () => sub.remove();
  }, [session, syncNow]);

  const value = useMemo<SyncContextValue>(
    () => ({
      isSyncing,
      isOffline,
      lastSyncedAt,
      syncError,
      syncNow,
      markArticleState,
    }),
    [isSyncing, isOffline, lastSyncedAt, syncError, syncNow, markArticleState]
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
};

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used inside SyncProvider');
  return ctx;
}

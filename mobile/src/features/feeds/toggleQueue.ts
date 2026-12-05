export interface ToggleQueueCallbacks<TResult> {
  updateRemote: (subscriptionId: string, enabled: boolean) => Promise<TResult>;
  getResultEnabled: (result: TResult) => boolean;
  onOptimisticChange: (subscriptionId: string, enabled: boolean | undefined) => void;
  onConfirmed: (subscriptionId: string, result: TResult, isSettled: boolean) => void;
  onReverted: (subscriptionId: string, confirmedEnabled: boolean, error: unknown) => void;
}

interface PendingEntry {
  desiredEnabled: boolean;
  lastConfirmedEnabled: boolean;
  cancelled: boolean;
}

export interface FeedToggleQueue {
  toggle: (subscriptionId: string, nextEnabled: boolean, currentServerEnabled: boolean) => void;
  hasPending: (subscriptionId: string) => boolean;
  cancel: (subscriptionId: string) => void;
  dispose: () => void;
}

/**
 * Serializes RSS feed toggle requests per subscription ID while applying
 * optimistic UI updates synchronously. Coalesces rapid toggles on the same feed
 * so out-of-order responses or background refetches never flicker the switch.
 */
export function createFeedToggleQueue<TResult>(
  callbacks: ToggleQueueCallbacks<TResult>
): FeedToggleQueue {
  const entries = new Map<string, PendingEntry>();
  let disposed = false;

  const isActive = (entry: PendingEntry) => !disposed && !entry.cancelled;

  const flush = async (subscriptionId: string, entry: PendingEntry): Promise<void> => {
    while (isActive(entry) && entry.desiredEnabled !== entry.lastConfirmedEnabled) {
      const targetEnabled = entry.desiredEnabled;
      try {
        const result = await callbacks.updateRemote(subscriptionId, targetEnabled);
        if (!isActive(entry)) return;
        const confirmedEnabled = callbacks.getResultEnabled(result);
        entry.lastConfirmedEnabled = confirmedEnabled;

        const userChangedWhileInFlight = entry.desiredEnabled !== targetEnabled;
        const isSettled = !userChangedWhileInFlight || entry.desiredEnabled === confirmedEnabled;
        callbacks.onConfirmed(subscriptionId, result, isSettled);

        if (isSettled) {
          entries.delete(subscriptionId);
          callbacks.onOptimisticChange(subscriptionId, undefined);
          return;
        }
      } catch (err) {
        if (!isActive(entry)) return;
        if (entry.desiredEnabled === entry.lastConfirmedEnabled) {
          // User already toggled back to the last confirmed backend state.
          entries.delete(subscriptionId);
          callbacks.onOptimisticChange(subscriptionId, undefined);
          return;
        }

        const revertTo = entry.lastConfirmedEnabled;
        entries.delete(subscriptionId);
        callbacks.onReverted(subscriptionId, revertTo, err);
        callbacks.onOptimisticChange(subscriptionId, undefined);
        return;
      }
    }

    if (isActive(entry)) {
      entries.delete(subscriptionId);
      callbacks.onOptimisticChange(subscriptionId, undefined);
    }
  };

  return {
    toggle(subscriptionId: string, nextEnabled: boolean, currentServerEnabled: boolean) {
      if (disposed) return;
      const existing = entries.get(subscriptionId);
      if (existing) {
        if (existing.desiredEnabled === nextEnabled) return;
        existing.desiredEnabled = nextEnabled;
        callbacks.onOptimisticChange(subscriptionId, nextEnabled);
        return;
      }

      if (currentServerEnabled === nextEnabled) return;

      const entry: PendingEntry = {
        desiredEnabled: nextEnabled,
        lastConfirmedEnabled: currentServerEnabled,
        cancelled: false,
      };
      entries.set(subscriptionId, entry);
      callbacks.onOptimisticChange(subscriptionId, nextEnabled);
      void flush(subscriptionId, entry);
    },

    hasPending(subscriptionId: string) {
      return entries.has(subscriptionId);
    },

    cancel(subscriptionId: string) {
      const existing = entries.get(subscriptionId);
      if (!existing) return;
      existing.cancelled = true;
      entries.delete(subscriptionId);
      callbacks.onOptimisticChange(subscriptionId, undefined);
    },

    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        entry.cancelled = true;
      }
      entries.clear();
    },
  };
}

export interface ToggleQueueCallbacks<TResult> {
  updateRemote: (subscriptionId: string, enabled: boolean) => Promise<TResult>;
  getResultEnabled: (result: TResult) => boolean;
  onOptimisticChange: (subscriptionId: string, enabled: boolean | undefined) => void;
  onConfirmed: (subscriptionId: string, result: TResult, isSettled: boolean) => void;
  onReverted: (subscriptionId: string, confirmedEnabled: boolean, error: unknown) => void;
}

interface PendingEntry {
  inFlight: boolean;
  desiredEnabled: boolean;
  lastConfirmedEnabled: boolean;
}

export interface FeedToggleQueue {
  toggle: (subscriptionId: string, nextEnabled: boolean, currentServerEnabled: boolean) => void;
  hasPending: (subscriptionId: string) => boolean;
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

  const flush = async (subscriptionId: string, entry: PendingEntry): Promise<void> => {
    try {
      while (entry.desiredEnabled !== entry.lastConfirmedEnabled) {
        const targetEnabled = entry.desiredEnabled;
        try {
          const result = await callbacks.updateRemote(subscriptionId, targetEnabled);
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

      entries.delete(subscriptionId);
      callbacks.onOptimisticChange(subscriptionId, undefined);
    } finally {
      entry.inFlight = false;
    }
  };

  return {
    toggle(subscriptionId: string, nextEnabled: boolean, currentServerEnabled: boolean) {
      const existing = entries.get(subscriptionId);
      if (existing) {
        if (existing.desiredEnabled === nextEnabled) return;
        existing.desiredEnabled = nextEnabled;
        callbacks.onOptimisticChange(subscriptionId, nextEnabled);
        return;
      }

      if (currentServerEnabled === nextEnabled) return;

      const entry: PendingEntry = {
        inFlight: true,
        desiredEnabled: nextEnabled,
        lastConfirmedEnabled: currentServerEnabled,
      };
      entries.set(subscriptionId, entry);
      callbacks.onOptimisticChange(subscriptionId, nextEnabled);
      void flush(subscriptionId, entry);
    },

    hasPending(subscriptionId: string) {
      return entries.has(subscriptionId);
    },
  };
}

'use client';

import { useMemo, useSyncExternalStore } from 'react';

import { pendingQueues, subscribePending } from '@/lib/sync/client';
import type { NoteQueue } from '@/lib/sync/types';
import type { Tier } from '@/lib/tiers';

const NOTHING: readonly NoteQueue[] = [];

/** What this device has not been able to tell the server yet. */
export const usePendingQueues = (): readonly NoteQueue[] =>
  useSyncExternalStore(subscribePending, pendingQueues, () => NOTHING);

export function useTierQueues(tier: Tier): readonly NoteQueue[] {
  const queues = usePendingQueues();
  return useMemo(() => {
    const own = queues.filter((queue) => queue.tier === tier);
    return own.length > 0 ? own : NOTHING;
  }, [queues, tier]);
}

export function usePendingSummary() {
  const queues = usePendingQueues();
  return useMemo(() => {
    const ops = queues.flatMap((queue) => queue.ops);
    return {
      waiting: ops.filter(({ state }) => state !== 'blocked').length,
      blocked: ops.length - ops.filter(({ state }) => state !== 'blocked').length,
      /** Sending was tried and did not work. */
      failing: ops.some(({ state, failures }) => state !== 'blocked' && failures > 0),
    };
  }, [queues]);
}

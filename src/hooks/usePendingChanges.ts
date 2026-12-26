'use client';

import { useMemo, useSyncExternalStore } from 'react';

import type { OtpChange } from '@/lib/otp/changes';
import { pendingOtp, subscribeOtp } from '@/lib/otp/pending';
import { pendingQueues, pendingTags, subscribePending, tagAliases } from '@/lib/sync/client';
import type { NoteQueue, TagQueue } from '@/lib/sync/types';
import type { Tier } from '@/lib/tiers';

const NOTHING: readonly NoteQueue[] = [];
const NO_TAGS: readonly TagQueue[] = [];
const NO_OTP: readonly OtpChange[] = [];
const NO_ALIASES: ReadonlyMap<string, string> = new Map();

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

export const usePendingTags = (): readonly TagQueue[] =>
  useSyncExternalStore(subscribePending, pendingTags, () => NO_TAGS);
export const useTagAliases = (): ReadonlyMap<string, string> =>
  useSyncExternalStore(subscribePending, tagAliases, () => NO_ALIASES);

export const usePendingOtp = (): readonly OtpChange[] => useSyncExternalStore(subscribeOtp, pendingOtp, () => NO_OTP);

export function usePendingSummary() {
  const queues = usePendingQueues();
  const tags = usePendingTags();
  const otp = usePendingOtp();
  return useMemo(() => {
    const ops = [
      ...[...queues, ...tags].flatMap((queue) => queue.ops as { state: string; failures: number }[]),
      ...otp.map(({ problem, failures }) => ({ state: problem ? 'blocked' : 'queued', failures })),
    ];
    return {
      waiting: ops.filter(({ state }) => state !== 'blocked').length,
      blocked: ops.length - ops.filter(({ state }) => state !== 'blocked').length,
      /** Sending was tried and did not work. */
      failing: ops.some(({ state, failures }) => state !== 'blocked' && failures > 0),
    };
  }, [queues, tags, otp]);
}

'use client';

import { useQueryClient, useMutation } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { toast } from 'sonner';
import posthog from '@/lib/analytics';
import {
  cancelAndSnapshot,
  filterOut,
  insertAtTop,
  patchInPlace,
  toggleArchive,
  rollbackItem,
  snapshotLists,
  sortTierLists,
  topPosition,
  invalidateSnapshots,
  type WithId,
  type Snapshot,
} from '@/lib/queryCache';
import { queueTierWrite } from '@/lib/tierWriteQueue';
import { registerStableKey } from '@/lib/stableKeyStore';
import { versionsKey } from '@/hooks/useVersions';
import { createTempId } from '@/lib/tempId';
import { TIER_ITEM, type Tier } from '@/lib/tiers';
import type { CommonUpdate } from './tierClient';

type UndeleteInput<T> = { id: string; note: T };
type UpdateInput<Content> = { id: string; title?: string; fileIds?: string[] } & CommonUpdate & Partial<Content>;
type ListContext<T> = { snapshots: Snapshot<T>[] };
export type CreateInput = { title: string; color?: string | null; pattern?: string | null; tags?: string[] };

function settledHandler<T>(qc: ReturnType<typeof useQueryClient>, tier: Tier) {
  return (_data: unknown, _err: unknown, _vars: unknown, context?: ListContext<T>) => {
    // Refetch only after all writes to this tier settle; otherwise a response
    // can erase another request's optimistic item/patch.
    if (qc.isMutating({ mutationKey: [tier] }) > 1) return;
    if (context?.snapshots?.length) return invalidateSnapshots(qc, context.snapshots);
    return qc.invalidateQueries({ queryKey: [tier] });
  };
}

/**
 * The fields every tier's optimistic temp note shares. Each tier spreads this
 * and adds its own body shape (content / encryptedBody / wrappedNoteKey).
 */
export function commonTempNote(input: CreateInput, tempId: string) {
  const now = new Date().toISOString();
  return {
    _id: tempId,
    title: input.title,
    archived: false,
    deletedAt: null,
    position: -1,
    createdAt: now,
    updatedAt: now,
    color: input.color ?? null,
    pattern: input.pattern ?? null,
    pinned: false,
    expiresAt: null,
    burnAfterReading: false,
    snoozedUntil: null,
    tags: input.tags ?? [],
  };
}

/**
 * Shared optimistic-create mutation: snapshot, insert a temp note at the top,
 * adopt the real id on success, and recover the cache (with a sticky toast) on
 * failure. Tiers supply only the api call and the temp-note builder.
 */
export function useCreateTier<T extends WithId, TInput>(
  tier: Tier,
  mutationFn: (input: TInput) => Promise<T>,
  buildTempNote: (input: TInput, tempId: string) => T,
  callbacks?: { onError?: (vars: TInput) => void },
) {
  const qc = useQueryClient();
  const item = TIER_ITEM[tier];
  return useMutation({
    // Never leave an optimistic write paused only in memory. Offline reads come
    // from the persisted query cache, but writes must either reach the server
    // or fail and roll back so the caller can keep a durable draft.
    networkMode: 'always',
    mutationKey: [tier],
    mutationFn,
    onMutate: async (input: TInput) => {
      const snapshots = await cancelAndSnapshot<T>(qc, tier);
      const tempId = createTempId();
      const temp = buildTempNote(input, tempId);
      insertAtTop(qc, snapshots, { ...temp, position: topPosition(snapshots) });
      sortTierLists(qc, snapshots);
      return { snapshots, tempId };
    },
    onSuccess: (data, _vars, context) => {
      if (data?._id && context?.tempId) {
        registerStableKey(data._id, context.tempId);
        patchInPlace(qc, snapshotLists<T>(qc, tier), context.tempId, data);
      }
      posthog.capture(`${item}_created`);
    },
    onError: (_err, vars, context) => {
      if (context) rollbackItem(qc, context.snapshots, context.tempId);
      posthog.capture('mutation_failed', { tier: item, operation: 'create' });
      toast.error(`Failed to create ${item}`, {
        description: 'Any unsaved draft is available from Continue.',
        duration: Infinity,
      });
      callbacks?.onError?.(vars);
    },
    // Not awaited: React Query holds `mutateAsync` open until onSettled's
    // promise settles, and the card already carries the server row from
    // onSuccess. Waiting on the list refetch would leave callers (the "Saving…"
    // toast, the draft slot) pending long after the note is saved and openable.
    onSettled: (data, err, vars, context) => {
      void settledHandler<T>(qc, tier)(data, err, vars, context);
    },
  });
}

export function useDeleteTier<T extends WithId>(tier: Tier, apiFn: (id: string) => Promise<unknown>) {
  const qc = useQueryClient();
  const item = TIER_ITEM[tier];
  return useMutation({
    networkMode: 'always',
    mutationKey: [tier],
    mutationFn: (id: string) => queueTierWrite(tier, id, () => apiFn(id)),
    onMutate: async (id: string) => {
      const snapshots = await cancelAndSnapshot<T>(qc, tier);
      filterOut(qc, snapshots, id);
      return { snapshots };
    },
    onSuccess: () => {
      posthog.capture(`${item}_deleted`);
    },
    onError: (_err: unknown, _id: string, context?: ListContext<T>) => {
      if (context) rollbackItem(qc, context.snapshots, _id);
      posthog.capture('mutation_failed', { tier: item, operation: 'delete' });
      toast.error(`Failed to delete ${item}`);
    },
    onSettled: settledHandler<T>(qc, tier),
  });
}

export function useUndeleteTier<T extends WithId>(tier: Tier, apiFn: (input: UndeleteInput<T>) => Promise<unknown>) {
  const qc = useQueryClient();
  const item = TIER_ITEM[tier];
  return useMutation({
    networkMode: 'always',
    mutationKey: [tier],
    mutationFn: (input: UndeleteInput<T>) => queueTierWrite(tier, input.id, () => apiFn(input)),
    onMutate: async ({ note }: UndeleteInput<T>) => {
      const snapshots = await cancelAndSnapshot<T>(qc, tier);
      insertAtTop(qc, snapshots, { ...note, deletedAt: null } as T);
      return { snapshots };
    },
    onError: (_err: unknown, _vars: UndeleteInput<T>, context?: ListContext<T>) => {
      if (context) rollbackItem(qc, context.snapshots, _vars.id);
      toast.error(`Failed to restore ${item}`);
    },
    onSettled: settledHandler<T>(qc, tier),
  });
}

export function useUpdateTier<T extends WithId, Content extends object>(
  tier: Tier,
  apiFn: (input: UpdateInput<Content>) => Promise<unknown>,
  contentField: keyof Content,
) {
  const qc = useQueryClient();
  const { data: session } = useSession();
  const item = TIER_ITEM[tier];
  const editsContent = (input: { title?: string } & Partial<Content>) =>
    input.title !== undefined || input[contentField] !== undefined;
  return useMutation({
    networkMode: 'always',
    mutationKey: [tier],
    mutationFn: (input: UpdateInput<Content>) => queueTierWrite(tier, input.id, () => apiFn(input)),
    onMutate: async (input: UpdateInput<Content>) => {
      const { id, archived, ...rest } = input;
      const snapshots = await cancelAndSnapshot<T>(qc, tier);
      const patch = {
        ...rest,
        ...(editsContent(input) ? { updatedAt: new Date().toISOString() } : {}),
      } as unknown as Partial<T>;
      const snoozeChange = 'snoozedUntil' in rest;
      if (archived !== undefined) {
        const meta = patch as { snoozedUntil?: string | null; position?: number };
        // Archiving or unarchiving by hand ends a snooze, as it does on the server.
        if (!snoozeChange) meta.snoozedUntil = null;
        // Ending a snooze moves the note to the top, as `wake` does on the server.
        if (snoozeChange && rest.snoozedUntil === null) {
          meta.position = topPosition(snapshots);
        }
        toggleArchive(qc, snapshots, id, archived, patch);
      } else {
        patchInPlace(qc, snapshots, id, patch);
      }
      if (rest.pinned !== undefined || snoozeChange) sortTierLists(qc, snapshots);
      return { snapshots, patch: { ...patch, ...(archived !== undefined ? { archived } : {}) } };
    },
    onSuccess: (_data: unknown, vars: UpdateInput<Content>) => {
      if ('snoozedUntil' in vars) {
        posthog.capture(`${item}_snoozed`, { snoozed: vars.snoozedUntil !== null });
      } else if (vars.archived !== undefined) {
        posthog.capture(`${item}_archived`, { archived: vars.archived });
      } else if (editsContent(vars)) {
        posthog.capture(`${item}_updated`);
      }
    },
    onError: (
      _err: unknown,
      _vars: UpdateInput<Content>,
      context?: { snapshots: Snapshot<T>[]; patch?: Partial<T> },
    ) => {
      if (context) {
        rollbackItem(qc, context.snapshots, _vars.id, context.patch);
        if (_vars.pinned !== undefined || 'snoozedUntil' in _vars) sortTierLists(qc, context.snapshots);
      }
      posthog.capture('mutation_failed', { tier: item, operation: 'update' });
      toast.error(`Failed to save ${item}`);
    },
    onSettled: (data: unknown, err: unknown, vars: UpdateInput<Content>, context?: ListContext<T>) => {
      // A title/content edit may have pushed a version snapshot server-side —
      // drop the cached timeline so an open/reopened history panel refetches.
      if (editsContent(vars)) {
        void qc.invalidateQueries({ queryKey: versionsKey(tier, vars.id, session?.user.id) });
      }
      return settledHandler<T>(qc, tier)(data, err, vars, context);
    },
  });
}

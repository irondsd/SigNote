'use client';

import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import posthog from '@/lib/analytics';
import { createTempId } from '@/lib/tempId';
import type { RouterOutputs } from '@/lib/routerOutputs';
import { TIERS } from '@/lib/tiers';
import { trpc } from '@/lib/trpc';
import { autoTagColor } from '@/config/noteStyles';
import type { ClientTag } from './useTags';

/**
 * Optimistically adjust the per-tag usage counts in the tags cache when a
 * note gains or loses tags. Purely cosmetic — keeps the picker/manager counts
 * in step without forcing a refetch; the next natural refetch corrects drift.
 */
export function useTagCountBump() {
  const utils = trpc.useUtils();
  return useCallback(
    (added: string[], removed: string[]) => {
      if (added.length === 0 && removed.length === 0) return;
      utils.tags.list.setData(undefined, (old) => {
        if (!old) return old;
        const counts = { ...old.counts };
        for (const id of added) counts[id] = (counts[id] ?? 0) + 1;
        for (const id of removed) counts[id] = Math.max(0, (counts[id] ?? 0) - 1);
        return { ...old, counts };
      });
    },
    [utils],
  );
}

type TagsCache = RouterOutputs['tags']['list'];

export function useTagMutations() {
  const utils = trpc.useUtils();
  const qc = useQueryClient();

  // An optimistic tag lacks only the bookkeeping fields, which nothing on the client reads.
  const patchTagsCache = (updater: (tags: ClientTag[]) => ClientTag[]) =>
    utils.tags.list.setData(undefined, (old) => old && { ...old, tags: updater(old.tags) as TagsCache['tags'] });

  const create = trpc.tags.create.useMutation({
    networkMode: 'always',
    onMutate: async ({ name, color }) => {
      await utils.tags.list.cancel();
      const tempId = createTempId();
      patchTagsCache((tags) => [
        ...tags,
        { _id: tempId, name: name.trim(), color: color ?? autoTagColor(name), createdAt: new Date().toISOString() },
      ]);
      return { tempId };
    },
    onSuccess: (tag, _vars, context) => {
      patchTagsCache((tags) => tags.filter((t) => t._id !== context?.tempId));
      posthog.capture('tag_created');
      // Insert immediately so chips/lookup reflect the new tag before refetch.
      patchTagsCache((tags) =>
        tags.some((t) => t._id === tag._id) ? tags : [...tags, tag].sort((a, b) => a.name.localeCompare(b.name)),
      );
    },
    onError: (_error, _vars, context) => {
      patchTagsCache((tags) => tags.filter((t) => t._id !== context?.tempId));
      toast.error('Failed to create tag');
    },
    onSettled: () => utils.tags.list.invalidate(),
  });

  const update = trpc.tags.update.useMutation({
    networkMode: 'always',
    onMutate: async ({ id, ...patch }) => {
      await utils.tags.list.cancel();
      const snapshot = utils.tags.list.getData();
      patchTagsCache((tags) => tags.map((t) => (t._id === id ? { ...t, ...patch } : t)));
      return { snapshot };
    },
    onError: (_err, _vars, context) => {
      if (context?.snapshot) utils.tags.list.setData(undefined, context.snapshot);
      toast.error('Failed to update tag');
    },
    onSettled: () => utils.tags.list.invalidate(),
  });

  const remove = trpc.tags.delete.useMutation({
    networkMode: 'always',
    onMutate: async ({ id }) => {
      await utils.tags.list.cancel();
      const snapshot = utils.tags.list.getData();
      patchTagsCache((tags) => tags.filter((t) => t._id !== id));
      return { snapshot };
    },
    onSuccess: () => posthog.capture('tag_deleted'),
    onError: (_err, _vars, context) => {
      if (context?.snapshot) utils.tags.list.setData(undefined, context.snapshot);
      toast.error('Failed to delete tag');
    },
    onSettled: () => {
      utils.tags.list.invalidate();
      // Cards/lists embed the deleted id; refresh so it's dropped server-side too.
      for (const root of TIERS) qc.invalidateQueries({ queryKey: [root] });
    },
  });

  return { create, update, remove };
}

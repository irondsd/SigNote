'use client';

import { useCallback } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { v7 as uuidv7 } from 'uuid';
import posthog from '@/lib/analytics';
import { addTagChange, pendingTags } from '@/lib/sync/client';
import { layTagsOver } from '@/lib/sync/tagQueue';
import type { TagChange } from '@/lib/sync/types';
import { normalizeTagName } from '@/lib/tagName';
import type { ClientTag } from '@/lib/tiers';
import { trpc } from '@/lib/trpc';
import { autoTagColor, type TagColor } from '@/config/noteStyles';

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

/** Like notes, tags are changed on the device first and sent from there. A change succeeds once it is on disk. */
export function useTagMutations() {
  const utils = trpc.useUtils();

  const onServer = (): ClientTag[] => utils.tags.list.getData()?.tags ?? [];
  const named = (name: string) => layTagsOver(onServer(), pendingTags()).find((tag) => tag.name === name);
  const change = (id: string, made: TagChange) =>
    addTagChange(id, made, onServer().find((tag) => tag._id === id) ?? null);

  const create = useMutation({
    mutationFn: async ({ name: typed, color }: { name: string; color?: TagColor }): Promise<{ _id: string }> => {
      const name = normalizeTagName(typed);
      const existing = named(name);
      if (existing) return existing;
      const id = uuidv7();
      await change(id, { kind: 'create', name, color: color ?? autoTagColor(name) });
      posthog.capture('tag_created');
      return { _id: id };
    },
    onError: () => toast.error('Failed to create tag'),
  });

  const update = useMutation({
    mutationFn: async ({ id, name: typed, color }: { id: string; name?: string; color?: TagColor }) => {
      const name = typed === undefined ? undefined : normalizeTagName(typed);
      const other = name === undefined ? undefined : named(name);
      if (other && other._id !== id) {
        toast.error('Failed to update tag', { description: 'There is already a tag with that name.' });
        return;
      }
      await change(id, { kind: 'update', patch: { ...(name && { name }), ...(color && { color }) } });
    },
    onError: () => toast.error('Failed to update tag'),
  });

  const remove = useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      await change(id, { kind: 'delete' });
      posthog.capture('tag_deleted');
    },
    onError: () => toast.error('Failed to delete tag'),
  });

  return { create, update, remove };
}

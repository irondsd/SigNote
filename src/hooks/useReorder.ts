'use client';

import { useCallback } from 'react';
import { useQueryClient, useMutation, type InfiniteData } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useUpdateNote } from '@/hooks/useNoteMutations';
import { queueTierWrite } from '@/lib/tierWriteQueue';
import { repaginate, rollbackItem } from '@/lib/queryCache';
import { trpcClient } from '@/lib/trpcClient';
import type { CachedNote, Tier } from '@/lib/tiers';

type ReorderInput<T> = {
  note: T;
  position: number;
  /** Where that puts it in the list on screen. */
  newIndex: number;
};

type WithId = { _id: string };
type Listed = WithId & { archived: boolean };

/** Moves a card. Notes go through the outbox like their other changes; see `lib/sync`. */
export function useReorder<T extends WithId>(tier: Tier) {
  const { mutate: moveNote } = useUpdateNote();
  const { mutate: move } = useMoveOnServer<T & Listed>(tier);
  return useCallback(
    (input: ReorderInput<T>) => {
      if (tier === 'notes') {
        moveNote({ id: input.note._id, note: input.note as unknown as CachedNote, position: input.position });
      } else {
        move({ ...(input as ReorderInput<T & Listed>), id: input.note._id });
      }
    },
    [move, moveNote, tier],
  );
}

function useMoveOnServer<T extends Listed>(tier: Tier) {
  const qc = useQueryClient();

  return useMutation({
    networkMode: 'always',
    mutationKey: [tier],
    mutationFn: async ({ id, position }: ReorderInput<T> & { id: string }) =>
      queueTierWrite<unknown>(tier, id, () => trpcClient[tier].setPosition.mutate({ id, position })),
    onMutate: async ({ id, position, newIndex }) => {
      await qc.cancelQueries({ queryKey: [tier] });
      const snapshots = qc.getQueriesData<InfiniteData<T[]>>({ queryKey: [tier] });

      snapshots.forEach(([key, data]) => {
        if (!data) return;

        const allItems = data.pages.flat();
        const itemIndex = allItems.findIndex((n) => n._id === id);
        if (itemIndex === -1) return;

        const [movedItem] = allItems.splice(itemIndex, 1);
        allItems.splice(newIndex, 0, { ...movedItem, position });

        qc.setQueryData(key, repaginate(data, allItems));
      });

      return { snapshots, reordered: true };
    },
    onError: (_err, { id }, context) => {
      if (context) rollbackItem(qc, context.snapshots, id, undefined, true);
      toast.error(`Failed to reorder ${tier}`);
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: [tier] }) <= 1) return qc.invalidateQueries({ queryKey: [tier] });
    },
  });
}

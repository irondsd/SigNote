'use client';

import { useCallback } from 'react';

import { useUpdateNote } from '@/hooks/useNoteMutations';
import type { Tier, TierNotes } from '@/lib/tiers';

/** Moves a card. */
export function useReorder(tier: Tier) {
  const { mutate } = useUpdateNote(tier);
  return useCallback((note: TierNotes[Tier], position: number) => mutate({ id: note._id, note, position }), [mutate]);
}

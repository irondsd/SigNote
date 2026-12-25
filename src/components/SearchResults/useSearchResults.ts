import { useMemo } from 'react';
import { useSession } from 'next-auth/react';

import type { TierListQuery } from '@/components/BaseGrid/gridProps';
import type { TierCount, TierSet } from '@/components/TierToggle/TierToggle';
import { useEncryption } from '@/contexts/EncryptionContext';
import { useNotes, useSeals, useSecrets } from '@/hooks/useNotes';

type SearchParams = {
  /** Already trimmed. */
  search: string;
  tiers: TierSet;
  tagId?: string;
};

export type TierResults<T> = {
  notes: T[];
  /**
   * The number for the tier's badge; none for a deselected tier, which shows no
   * badge rather than "0".
   */
  count: TierCount | undefined;
  isLoading: boolean;
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMore: () => void;
};

type TierStatus = { shown: boolean; available: boolean; isLoading: boolean };

function useTierResults<T>(query: TierListQuery<T>, { shown, available, isLoading }: TierStatus): TierResults<T> {
  const pages = query.data?.pages;
  const notes = useMemo(() => (shown && available && pages ? pages.flat() : []), [shown, available, pages]);
  const length = notes.length;
  const count = useMemo(
    () => (shown ? { count: length, more: query.hasNextPage } : undefined),
    [shown, length, query.hasNextPage],
  );
  return {
    notes,
    count,
    isLoading: shown && isLoading,
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    loadMore: () => void query.fetchNextPage(),
  };
}

/** One search across every selected tier. */
export function useSearchResults({ search, tiers, tagId }: SearchParams) {
  const { data: session, status: sessionStatus } = useSession();
  const { phase } = useEncryption();
  const vaultAvailable = !!session?.user?.id && (phase === 'locked' || phase === 'unlocked');

  // A tag filter alone (no text) is a valid search.
  const enabled = search.length > 0 || !!tagId;

  // Keep `search` constant per tier and toggle `enabled` instead of repointing the
  // query to an empty search. Switching to '' would fetch (and cache) the entire tier,
  // which then briefly flashes when the tier is re-enabled before the debounced search
  // key catches up. Disabled queries simply retain their cached results.
  const params = { archived: undefined, search, tags: tagId ? [tagId] : undefined };
  const notesQuery = useNotes({ ...params, enabled: enabled && tiers.has('notes') });
  const secretsQuery = useSecrets({ ...params, enabled: enabled && tiers.has('secrets') });
  const sealsQuery = useSeals({ ...params, enabled: enabled && tiers.has('seals') });

  // Treat prerequisite-pending states as loading so the empty state can't flash before
  // the queries are even enabled. Notes wait on the session; vault tiers wait on `phase`
  // (which already subsumes session loading). A disabled query reports isLoading === false,
  // which is why these guards are needed beyond `isLoading` alone.
  const notes = useTierResults(notesQuery, {
    shown: tiers.has('notes'),
    available: true,
    isLoading: sessionStatus === 'loading' || notesQuery.isLoading,
  });
  const secrets = useTierResults(secretsQuery, {
    shown: tiers.has('secrets'),
    available: vaultAvailable,
    isLoading: phase === 'loading' || (vaultAvailable && secretsQuery.isLoading),
  });
  const seals = useTierResults(sealsQuery, {
    shown: tiers.has('seals'),
    available: vaultAvailable,
    isLoading: phase === 'loading' || (vaultAvailable && sealsQuery.isLoading),
  });

  return {
    enabled,
    notes,
    secrets,
    seals,
    isLoading: notes.isLoading || secrets.isLoading || seals.isLoading,
    total: notes.notes.length + secrets.notes.length + seals.notes.length,
  };
}

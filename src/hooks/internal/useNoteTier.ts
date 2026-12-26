import { hashKey, useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { isOnline } from '@/lib/connectivity';
import { useTierQueues } from '@/hooks/usePendingChanges';
import { layPendingOver } from '@/lib/sync/applyPending';
import { hasMorePages } from '@/lib/sync/queryLists';
import type { Row } from '@/lib/sync/types';
import type { TierFilters } from '@/lib/tierQueryKey';
import type { Tier, TierNotes } from '@/lib/tiers';
import { tierQueryOptions } from './tierPagination';

const SEARCH_DEBOUNCE_MS = 100;

export type TierListParams = TierFilters & { enabled?: boolean };

export const useNoteTier = <T extends Tier>(tier: T, params: TierListParams) => {
  const { search = '', enabled = true, ...filters } = params;
  const client = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const [debouncedSearch, setDebouncedSearch] = useState(search);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timeout);
  }, [search]);

  // The device has nothing newer to say than what it already showed.
  const refreshWhenOnline = (): 'always' | false => (isOnline() ? 'always' : false);
  const refreshWhenIdle = (): 'always' | false =>
    client.isMutating({ mutationKey: [tier] }) === 0 ? refreshWhenOnline() : false;

  const options = tierQueryOptions(tier, userId, { ...filters, search: debouncedSearch });
  const { queryKey } = options;
  const keyHash = hashKey(queryKey);
  const queues = useTierQueues(tier);
  // The cache keeps what the server said; what it does not know yet is laid on top here.
  const select = useCallback(
    (data: InfiniteData<TierNotes[T][], number>) =>
      layPendingOver(data as unknown as InfiniteData<Row[]>, queryKey, queues, {
        hasMore: hasMorePages(data.pages),
      }) as unknown as typeof data,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is a new array each time; its hash is not
    [keyHash, queues],
  );

  return useInfiniteQuery({
    ...options,
    select,
    refetchOnMount: refreshWhenOnline,
    // Another device can change a fresh list. During an optimistic write,
    // let its settled handler refresh instead of overwriting local edits.
    refetchOnWindowFocus: refreshWhenIdle,
    refetchOnReconnect: refreshWhenIdle,
    enabled: userId !== undefined && enabled,
  });
};

import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import type { TierFilters } from '@/lib/tierQueryKey';
import type { Tier } from '@/lib/tiers';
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

  const refreshWhenIdle = (): 'always' | false => (client.isMutating({ mutationKey: [tier] }) === 0 ? 'always' : false);

  return useInfiniteQuery({
    ...tierQueryOptions(tier, userId, { ...filters, search: debouncedSearch }),
    // Another device can change a fresh list. During an optimistic write,
    // let its settled handler refresh instead of overwriting local edits.
    refetchOnWindowFocus: refreshWhenIdle,
    refetchOnReconnect: refreshWhenIdle,
    enabled: userId !== undefined && enabled,
  });
};

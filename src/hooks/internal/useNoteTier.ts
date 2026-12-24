import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { tierQueryOptions, type TierFilters, type TierConfig } from './tierPagination';

const SEARCH_DEBOUNCE_MS = 100;

export type TierListParams = TierFilters & { enabled?: boolean };

export const useNoteTier = <T>(config: TierConfig, params: TierListParams) => {
  const { search = '', enabled = true, ...filters } = params;
  const client = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const [debouncedSearch, setDebouncedSearch] = useState(search);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timeout);
  }, [search]);

  const refreshWhenIdle = (): 'always' | false =>
    client.isMutating({ mutationKey: [config.key] }) === 0 ? 'always' : false;

  return useInfiniteQuery({
    ...tierQueryOptions<T>(config, userId, { ...filters, search: debouncedSearch }),
    // Another device can change a fresh list. During an optimistic write,
    // let its settled handler refresh instead of overwriting local edits.
    refetchOnWindowFocus: refreshWhenIdle,
    refetchOnReconnect: refreshWhenIdle,
    enabled: userId !== undefined && enabled,
  });
};

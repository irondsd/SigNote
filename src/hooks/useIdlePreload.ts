'use client';

import { useEffect, useRef } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { tierPrefetchOptions } from './internal/tierPagination';
import { scheduleIdle } from '@/lib/scheduleIdle';

export function useIdlePreload(): void {
  const queryClient = useQueryClient();
  const { data: session } = useSession();
  const userId = session?.user?.id;

  // An idle browser can still be waiting for the network. Give visible
  // queries first use of the account lock before warming offline lists.
  const busy = useIsFetching({ type: 'active' }) > 0;
  const preloaded = useRef<string | null>(null);

  useEffect(() => {
    if (!userId) {
      preloaded.current = null;
      return;
    }
    if (busy || preloaded.current === userId) return;

    return scheduleIdle(() => {
      preloaded.current = userId;
      queryClient.prefetchInfiniteQuery(tierPrefetchOptions('secrets', userId));
      queryClient.prefetchInfiniteQuery(tierPrefetchOptions('seals', userId));
    });
  }, [userId, queryClient, busy]);
}

'use client';

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { tierPrefetchOptions } from './internal/tierPagination';
import { encryptionProfileQuery } from '@/lib/encryptionProfileQuery';
import { scheduleIdle } from '@/lib/scheduleIdle';

// Reached through links that are not on screen most of the time, so the router
// has not fetched them. Offline it then falls back to loading the document, which
// works but forgets the unlocked vault.
const PAGES = ['/archive', '/secrets/archive', '/seals/archive', '/tags', '/search'];

export function useIdlePreload(): void {
  const router = useRouter();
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
      // Offline, Secrets and Seals have to know whether there is a vault to unlock.
      queryClient.prefetchQuery(encryptionProfileQuery(userId));
      for (const page of PAGES) router.prefetch(page);
    });
  }, [userId, queryClient, router, busy]);
}

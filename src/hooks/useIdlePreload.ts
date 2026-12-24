'use client';

import { useEffect, useRef } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { buildTierPrefetchOptions } from './internal/tierPagination';
import { SECRETS_CONFIG } from './useSecrets';
import { SEALS_CONFIG } from './useSeals';
import type { CachedSecretNote } from './useSecretMutations';
import type { CachedSealNote } from './useSealMutations';

function scheduleIdle(fn: () => void): () => void {
  if (typeof requestIdleCallback !== 'undefined') {
    const id = requestIdleCallback(fn, { timeout: 5000 });
    return () => cancelIdleCallback(id);
  }
  // Safari fallback
  const id = setTimeout(fn, 200);
  return () => clearTimeout(id);
}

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
      queryClient.prefetchInfiniteQuery(buildTierPrefetchOptions<CachedSecretNote>(SECRETS_CONFIG, userId));
      queryClient.prefetchInfiniteQuery(buildTierPrefetchOptions<CachedSealNote>(SEALS_CONFIG, userId));
    });
  }, [userId, queryClient, busy]);
}

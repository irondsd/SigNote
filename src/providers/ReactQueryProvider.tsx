'use client';

import dynamic from 'next/dynamic';
import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { useSession } from 'next-auth/react';
import { useEffect, useRef, useState, type FC, type ReactNode } from 'react';

import { trpc } from '@/lib/trpc';
import { batchGenerationHeaders, generationLink, unauthorizedLink } from '@/lib/trpcLinks';
import { watchedFetch } from '@/lib/connectivity';
import { getSessionClientHeaders } from '@/lib/sessionClient';
import { getQueryClient } from '@/utils/getQueryClient';
import { setActiveAccountId } from '@/lib/accountScope';
import { clearStableKeys } from '@/lib/stableKeyStore';
import { claimLegacyDrafts } from '@/lib/draft';
import { startSync } from '@/lib/sync/client';

// ssr:false ensures QueryPersister and all its imports (idb-keyval, persist client)
// are never included in the server bundle or evaluated during SSR / static generation.
const QueryPersister = dynamic(() => import('./QueryPersister'), { ssr: false });

// tRPC query keys don't carry the userId, so the in-memory cache must be cleared
// on sign-out to prevent a subsequent user (same tab, no reload) from reading
// the previous user's cached data. The persisted IDB copy is dropped separately
// by AuthSessionProvider's purgeAccountData, once the server confirms it.
const QueryCacheGuard: FC = () => {
  const { data: session, status } = useSession();
  const queryClient = useQueryClient();
  const previousUserId = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (status === 'loading') return;
    const userId = status === 'authenticated' ? (session?.user.id ?? null) : null;
    const changed = setActiveAccountId(userId);
    if (userId) claimLegacyDrafts(userId);

    // Clear on every confirmed sign-out and on a direct authenticated A → B
    // transition. The latter is uncommon, but portable ids make retaining A's
    // cache while B owns the same id a privacy boundary rather than stale UI.
    if (status === 'unauthenticated' || (previousUserId.current !== undefined && previousUserId.current !== userId)) {
      queryClient.clear();
    }
    if (changed) clearStableKeys();
    previousUserId.current = userId;
  }, [session?.user.id, status, queryClient]);
  return null;
};

/** Sends what this device has waiting for the account, for as long as it is signed in. */
const SyncRunner: FC = () => {
  const { data: session, status } = useSession();
  const userId = status === 'authenticated' ? session?.user.id : undefined;
  useEffect(() => (userId ? startSync(userId) : undefined), [userId]);
  return null;
};

export const ReactQueryProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const queryClient = getQueryClient();
  // Stable tRPC client for the lifetime of the provider. The 401 → sign-out
  // behavior currently lives in lib/api.ts (REST); a dedicated error link will
  // move here in Phase 2 once hooks call tRPC.
  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        unauthorizedLink,
        generationLink,
        httpBatchLink({
          url: '/api/trpc',
          fetch: watchedFetch,
          headers: ({ opList }) => ({ ...getSessionClientHeaders(), ...batchGenerationHeaders(opList) }),
        }),
      ],
    }),
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        {children}
        <QueryPersister />
        <QueryCacheGuard />
        <SyncRunner />
      </QueryClientProvider>
    </trpc.Provider>
  );
};

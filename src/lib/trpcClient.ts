import { createTRPCClient, httpBatchLink, httpLink, splitLink } from '@trpc/client';

import type { AppRouter } from '@/server/routers/_app';
import { batchGenerationHeaders, generationLink, unauthorizedLink } from './trpcLinks';
import { watchedFetch } from './connectivity';
import { getSessionClientHeaders } from './sessionClient';

/**
 * Vanilla (imperative) tRPC client for code paths that call procedures outside
 * React Query's hook integration — chiefly the note/secret/seal infinite-query
 * fetchers and their optimistic mutations, which keep their hand-tuned cache
 * layer (lib/queryCache.ts) and so can't use `trpc.*.useQuery`. Fully typed
 * against `AppRouter`.
 */
export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    unauthorizedLink,
    generationLink,
    splitLink({
      // A page of the change feed can be megabytes. Nothing else is to wait for it.
      condition: ({ path }) => path === 'sync.pull',
      true: httpLink({
        url: '/api/trpc',
        fetch: watchedFetch,
        headers: ({ op }) => ({ ...getSessionClientHeaders(), ...batchGenerationHeaders([op]) }),
      }),
      false: httpBatchLink({
        url: '/api/trpc',
        fetch: watchedFetch,
        headers: ({ opList }) => ({ ...getSessionClientHeaders(), ...batchGenerationHeaders(opList) }),
      }),
    }),
  ],
});

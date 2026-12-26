import { createTRPCClient, httpBatchLink } from '@trpc/client';

import type { AppRouter } from '@/server/routers/_app';
import { handleUnauthorized } from './authRedirect';
import { watchedFetch } from './connectivity';
import { getSessionClientHeaders } from './sessionClient';
import { batchGenerationHeaders, generationLink } from './trpcLinks';

/**
 * The authenticator's own tRPC client — the same transport as `trpcClient` but
 * deliberately without `unauthorizedLink`.
 *
 * That link exists so a 401 anywhere else signs the user out: it toasts,
 * broadcasts a logout to every tab and navigates to `/`. Keeping this client
 * separate lets the vault finish its own error handling before a rejected
 * session starts the shared sign-out and local-data cleanup flow.
 */
export const otpTrpcClient = createTRPCClient<AppRouter>({
  links: [
    generationLink,
    httpBatchLink({
      url: '/api/trpc',
      fetch: watchedFetch,
      headers: ({ opList }) => ({ ...getSessionClientHeaders(), ...batchGenerationHeaders(opList) }),
    }),
  ],
});

/** True when a thrown tRPC error means "the session is gone", not "this failed". */
function isUnauthorized(err: unknown): boolean {
  const data = (err as { data?: { code?: string } } | undefined)?.data;
  return data?.code === 'UNAUTHORIZED';
}

/** A rejected Authenticator request is a confirmed session termination. */
export async function handleOtpUnauthorized(err: unknown): Promise<boolean> {
  if (!isUnauthorized(err)) return false;
  await handleUnauthorized();
  return true;
}

/**
 * A compare-and-set conflict carries the current row under `data.conflict`, or null
 * if there is none any more. Undefined for any other error.
 */
export function conflictRow<T>(err: unknown): T | null | undefined {
  const data = (err as { data?: { code?: string; conflict?: T } } | undefined)?.data;
  return data?.code === 'CONFLICT' && 'conflict' in data ? (data.conflict ?? null) : undefined;
}

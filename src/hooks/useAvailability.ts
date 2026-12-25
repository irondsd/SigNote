'use client';

import { useSyncExternalStore } from 'react';
import { useSession } from 'next-auth/react';

import { isOfflineCopyRead, subscribeOfflineCopy } from '@/lib/offlineCopy';

/**
 * - `ready`: there is data, or nobody is signed in to have any.
 * - `loading`: it may still arrive, from the server or from this device's copy.
 * - `unavailable`: it is not here. That is not the same as empty: offline it was
 *   never downloaded, online the server failed to give it.
 */
export type Availability = 'ready' | 'loading' | 'unavailable';

/**
 * What a page may say about a query. `isLoading` alone is not enough: it is false
 * for a query that waits for a connection, which made such a page claim that the
 * account had no notes.
 */
export function useAvailability(query: { data?: unknown; isLoading: boolean }): Availability {
  const { status } = useSession();
  const copyRead = useSyncExternalStore(subscribeOfflineCopy, isOfflineCopyRead, () => false);

  if (query.data !== undefined) return 'ready';
  if (status === 'unauthenticated') return 'ready';
  if (status === 'loading' || query.isLoading || !copyRead) return 'loading';
  return 'unavailable';
}

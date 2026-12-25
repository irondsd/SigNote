'use client';

// This file is loaded only on the client via next/dynamic ssr:false.
// All IDB and persistence imports are safe here — they never run on the server.

import { useEffect } from 'react';
import { defaultShouldDehydrateQuery, useQueryClient } from '@tanstack/react-query';
import { useSession } from 'next-auth/react';
import { persistQueryClient } from '@tanstack/react-query-persist-client';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import { confirmedQueryState } from '@/lib/confirmedQueryState';
import { queryCacheStorage } from '@/lib/idb';
import { setOfflineCopyRead } from '@/lib/offlineCopy';

const MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days — matches session maxAge

/**
 * The shape of the stored query data. Raise it when a query's cached data changes
 * in a way the code can no longer read: a field renamed, removed or given another
 * meaning, a page structured differently, a query key reused for something else.
 * An added field that the code treats as optional needs nothing. Raising it throws
 * away the offline copy on every device, so do not tie it to releases.
 */
export const QUERY_DATA_VERSION = 1;

export default function QueryPersister() {
  const queryClient = useQueryClient();
  const { data: session, status } = useSession();

  useEffect(() => {
    if (status !== 'authenticated' || !session?.user.id) return;
    let active = true;
    const persister = createAsyncStoragePersister({
      // Unsubscribing doesn't cancel a queued write or an in-flight restore.
      // Discard either when its account leaves before IndexedDB is ready.
      storage: {
        async getItem(key) {
          const saved = await queryCacheStorage.getItem(key);
          return active ? saved : null;
        },
        async setItem(key, value) {
          if (active) await queryCacheStorage.setItem(key, value);
        },
        async removeItem(key) {
          if (active) await queryCacheStorage.removeItem(key);
        },
      },
      key: 'signote-query-cache',
      throttleTime: 1000,
    });

    const [unsubscribe, restoredPromise] = persistQueryClient({
      queryClient,
      persister: {
        ...persister,
        persistClient: (client) =>
          persister.persistClient({
            ...client,
            clientState: confirmedQueryState(queryClient, client.clientState),
          }),
      },
      maxAge: MAX_AGE,
      // A single browser can sign into accounts that legitimately own the same
      // portable ids. Never hydrate one account's snapshot into another.
      buster: `${QUERY_DATA_VERSION}:${session.user.id}`,
      // The app also dehydrates pending queries for React rendering. Only
      // successful reads belong in the persistent JSON snapshot.
      dehydrateOptions: { shouldDehydrateMutation: () => false, shouldDehydrateQuery: defaultShouldDehydrateQuery },
      // NOTE Phase 3: if a TanStack Query key for encryption material is added,
      // add a shouldDehydrateQuery filter here to exclude it from IDB.
    });

    // Suppress unhandled rejection if restore fails (e.g. IDB blocked by browser)
    restoredPromise.catch(() => {}).then(() => active && setOfflineCopyRead(true));

    return () => {
      active = false;
      setOfflineCopyRead(false);
      unsubscribe();
    };
  }, [queryClient, session?.user.id, status]);

  return null;
}

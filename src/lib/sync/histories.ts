import type { QueryClient } from '@tanstack/react-query';

import type { Tier } from '@/lib/tiers';
import { versionsKey } from '@/lib/versionsKey';
import { versionsQuery } from '@/lib/versionsQuery';
import type { VersionRow } from './pendingHistory';
import type { Row } from './types';

/** How many notes this device has the history of without it being opened. */
const RECENT_NOTES = 20;
const AT_ONCE = 5;
/** In characters. The cached queries are stored as one piece, every time one of them changes. */
const MAX_SIZE = 2_000_000;

type Note = Pick<Row, '_id' | 'updatedAt'> & { tier: Tier };

/** Gets the history of the notes edited last, for when there is no connection. */
export async function keepRecentHistories(
  queryClient: QueryClient,
  userId: string,
  notes: Note[],
  goOn: () => boolean,
): Promise<void> {
  const isKept = ({ tier, _id, updatedAt }: Note) => {
    const state = queryClient.getQueryState(versionsKey(tier, _id, userId));
    return !!state?.data && !state.isInvalidated && state.dataUpdatedAt >= new Date(updatedAt).getTime();
  };
  const recent = [...notes]
    .sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : 1))
    .slice(0, RECENT_NOTES)
    .filter((note) => !isKept(note));

  let size = 0;
  for (let from = 0; from < recent.length && size < MAX_SIZE && goOn(); from += AT_ONCE) {
    const fetched = await Promise.allSettled(
      recent
        .slice(from, from + AT_ONCE)
        .map(({ tier, _id }) => queryClient.fetchQuery({ ...versionsQuery(tier, _id, userId), retry: false })),
    );
    // Whatever is wrong with one is likely to be wrong with the others.
    if (fetched.some(({ status }) => status === 'rejected')) return;
    size += JSON.stringify(fetched).length;
  }
}

/** The attachments that versions known here mention. */
export function filesInHistories(queryClient: QueryClient, userId: string, filesIn: (html: string) => string[]) {
  return queryClient
    .getQueriesData<VersionRow[]>({ queryKey: ['versions', userId] })
    .flatMap(([, versions]) => versions ?? [])
    .flatMap(({ fileIds, content }) => [...(fileIds ?? []), ...filesIn(content ?? '')]);
}

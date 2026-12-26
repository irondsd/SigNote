import type { InfiniteData } from '@tanstack/react-query';

import type { TierFilters } from '@/lib/tierQueryKey';
import { TIERS, type ClientTag, type Tier } from '@/lib/tiers';
import { isOver, listLocally } from './localLists';
import { replica } from './stores';
import type { Row } from './types';

/** The server's lists, answered by this device. */

/** What was asked for is not on this device, or it cannot tell. */
export class NotOnDeviceError extends Error {
  constructor() {
    super('NOT_ON_DEVICE');
    this.name = 'NotOnDeviceError';
  }
}

/**
 * Part of a list from this device's copy. A copy that does not hold everything
 * shows what it has, but never claims that there is nothing.
 */
export async function localRows(
  userId: string,
  tier: Tier,
  filters: TierFilters,
  { offset, limit }: { offset: number; limit: number },
): Promise<Row[]> {
  const copy = await replica.state(userId);
  if (!copy) throw new NotOnDeviceError();
  const found = listLocally(await replica.rows(userId, tier), filters);
  if (found.length === 0 && (!copy.complete || copy.recentDays !== undefined)) throw new NotOnDeviceError();
  return found.slice(offset, offset + limit);
}

/** The account's tags from this device's copy, and how many notes here have them. */
export async function localTags(userId: string): Promise<{ tags: ClientTag[]; counts: Record<string, number> }> {
  const copy = await replica.state(userId);
  if (!copy?.complete) throw new NotOnDeviceError();
  const counts: Record<string, number> = {};
  const now = Date.now();
  for (const tier of TIERS) {
    for (const note of await replica.rows(userId, tier)) {
      if (!isOver(note, now)) for (const id of note.tags) counts[id] = (counts[id] ?? 0) + 1;
    }
  }
  const tags = (await replica.tags(userId)).sort((a, b) => a.name.localeCompare(b.name));
  return { tags, counts };
}

type Pages = InfiniteData<unknown[], number>;
type StoredQuery = { state: { data: unknown }; fetch: () => Promise<unknown> };

/**
 * For TanStack Query's `persister`: a list that has nothing to show yet starts
 * with what this device has, and then asks the server.
 */
export async function startWithLocalPage<T>(
  ask: () => T | Promise<T>,
  query: StoredQuery,
  isOnline: () => boolean,
  firstPage: () => Promise<unknown[]>,
): Promise<T> {
  if (query.state.data !== undefined) return ask();
  const rows = await firstPage().catch(() => null);
  if (!rows) return ask();
  // Once this answer is in: a query does one thing at a time.
  if (isOnline()) setTimeout(() => void query.fetch().catch(() => undefined), 0);
  const pages: Pages = { pages: [rows], pageParams: [0] };
  return pages as T;
}

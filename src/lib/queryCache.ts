import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { POSITION_STEP } from '@/config/constants';
import { isInArchive, isSnoozeDue } from '@/lib/snooze';
import { readTierQueryKey } from '@/lib/tierQueryKey';
import type { Tier } from '@/lib/tiers';

export type WithId = { _id: string; archived: boolean; snoozedUntil?: string | Date | null };

/** Whether the list under `queryKey` is one the note would appear in, filters aside. */
export function belongsInView(queryKey: QueryKey, note: WithId): boolean {
  const { view } = readTierQueryKey(queryKey);
  return view === 'all' || isInArchive(note) === (view === 'archived');
}

export type Snapshot<T> = [QueryKey, InfiniteData<T[]> | undefined];

/** Every cached list of the tier, as it stands. */
export function snapshotLists<T>(qc: QueryClient, tier: Tier): Snapshot<T>[] {
  return qc.getQueriesData<InfiniteData<T[]>>({ queryKey: [tier] });
}

export async function cancelAndSnapshot<T>(qc: QueryClient, tier: Tier): Promise<Snapshot<T>[]> {
  await qc.cancelQueries({ queryKey: [tier] });
  return snapshotLists<T>(qc, tier);
}

export function restoreSnapshots<T>(qc: QueryClient, snapshots: Snapshot<T>[]): void {
  snapshots.forEach(([queryKey, data]) => qc.setQueryData(queryKey, data));
}

export function insertAtTop<T extends WithId>(qc: QueryClient, snapshots: Snapshot<T>[], item: T): void {
  snapshots.forEach(([queryKey, data]) => {
    if (!data) return;
    // Filtered lists are reconciled by the server.
    if (!belongsInView(queryKey, item) || readTierQueryKey(queryKey).isFiltered) return;
    const firstPage = data.pages[0] ?? [];
    qc.setQueryData(queryKey, {
      ...data,
      pages: [[item, ...firstPage], ...data.pages.slice(1)],
    });
  });
}

export function filterOut<T extends WithId>(qc: QueryClient, snapshots: Snapshot<T>[], id: string): void {
  snapshots.forEach(([queryKey, data]) => {
    if (!data) return;
    qc.setQueryData(queryKey, {
      ...data,
      pages: data.pages.map((page) => page.filter((n) => n._id !== id)),
    });
  });
}

export function patchInPlace<T extends WithId>(
  qc: QueryClient,
  snapshots: Snapshot<T>[],
  id: string,
  patch: Partial<T>,
): void {
  snapshots.forEach(([queryKey, data]) => {
    if (!data) return;
    qc.setQueryData(queryKey, {
      ...data,
      pages: data.pages.map((page) => page.map((n) => (n._id === id ? { ...n, ...patch } : n))),
    });
  });
}

export function invalidateSnapshots<T>(qc: QueryClient, snapshots: Snapshot<T>[]): Promise<void[]> {
  return Promise.all(snapshots.map(([queryKey]) => qc.invalidateQueries({ queryKey, exact: true })));
}

export function toggleArchive<T extends WithId>(
  qc: QueryClient,
  snapshots: Snapshot<T>[],
  id: string,
  archived: boolean,
  patch: Partial<T>,
): void {
  const foundNote = snapshots.flatMap(([, data]) => data?.pages.flat() ?? []).find((note) => note._id === id);
  if (!foundNote) return;

  const updated = { ...foundNote, ...patch, archived } as T;

  snapshots.forEach(([queryKey, data]) => {
    if (!data) return;
    if (belongsInView(queryKey, updated)) {
      const isListed = data.pages.some((page) => page.some((n) => n._id === id));
      if (readTierQueryKey(queryKey).isFiltered && !isListed) return;
      const firstPage = data.pages[0] ?? [];
      qc.setQueryData(queryKey, {
        ...data,
        pages: [
          [updated, ...firstPage.filter((n) => n._id !== id)],
          ...data.pages.slice(1).map((page) => page.filter((n) => n._id !== id)),
        ],
      });
    } else {
      qc.setQueryData(queryKey, {
        ...data,
        pages: data.pages.map((page) => page.filter((n) => n._id !== id)),
      });
    }
  });
}

/** A position that sorts above every cached note, for a note that moves to the top. */
export function topPosition<T extends WithId>(snapshots: Snapshot<T>[]): number {
  const positions = snapshots.flatMap(
    ([, data]) => data?.pages.flat().map((note) => (note as T & { position?: number }).position ?? 0) ?? [],
  );
  return Math.max(0, ...positions) + POSITION_STEP;
}

/** Roll back only this item. Other optimistic mutations may already be in the cache. */
export function rollbackItem<T extends WithId>(
  qc: QueryClient,
  snapshots: Snapshot<T>[],
  id: string,
  optimistic?: Partial<T>,
  restorePosition = false,
): void {
  for (const [key, before] of snapshots) {
    if (!before) continue;
    qc.setQueryData<InfiniteData<T[]>>(
      key,
      (current) => current && rollbackListItem(current, before, id, optimistic, restorePosition),
    );
  }
}

/** Used for both failed writes in the UI and unconfirmed writes in offline snapshots. */
export function rollbackListItem<T extends WithId>(
  current: InfiniteData<T[]>,
  before: InfiniteData<T[]>,
  id: string,
  optimistic?: Partial<T>,
  restorePosition = false,
): InfiniteData<T[]> {
  const previous = before.pages.flat().find((item) => item._id === id);
  const present = current.pages.flat().find((item) => item._id === id);
  if (!previous) return { ...current, pages: current.pages.map((page) => page.filter((item) => item._id !== id)) };
  if (!present) {
    if (optimistic && !('archived' in optimistic)) return current;
    const pageIndex = before.pages.findIndex((page) => page.some((item) => item._id === id));
    const index = before.pages[pageIndex].findIndex((item) => item._id === id);
    return {
      ...current,
      pages: current.pages.map((page, i) => {
        if (i !== pageIndex) return page;
        const restored = [...page];
        restored.splice(index, 0, previous);
        return restored;
      }),
    };
  }
  const restored = { ...present };
  for (const field of Object.keys(optimistic ?? previous) as (keyof T)[]) {
    if (!optimistic || JSON.stringify(present[field]) === JSON.stringify(optimistic[field])) {
      restored[field] = previous[field];
    }
  }
  if (restorePosition) {
    const ordered = current.pages.flat().filter((item) => item._id !== id);
    ordered.splice(
      before.pages.flat().findIndex((item) => item._id === id),
      0,
      restored,
    );
    return repaginate(current, ordered);
  }
  return {
    ...current,
    pages: current.pages.map((page) => page.map((item) => (item._id === id ? restored : item))),
  };
}

export function repaginate<T>(data: InfiniteData<T[]>, ordered: T[]): InfiniteData<T[]> {
  let offset = 0;
  return {
    ...data,
    pages: data.pages.map((page) => {
      const result = ordered.slice(offset, offset + page.length);
      offset += page.length;
      return result;
    }),
  };
}

/** Keep pin order immediate in ordinary lists, preserving the server's search ranking.
 *  Mirrors the browse ordering of `buildListQuery` in `src/db/tierSearch.ts`: pinned, then notes
 *  back from a snooze, then manual position. */
export function sortTierLists<T extends WithId>(qc: QueryClient, snapshots: Snapshot<T>[]): void {
  for (const [key] of snapshots) {
    if (readTierQueryKey(key).isSearch) continue;
    qc.setQueryData<InfiniteData<T[]>>(key, (data) => data && sortTierList(data));
  }
}

export function sortTierList<T extends WithId>(data: InfiniteData<T[]>): InfiniteData<T[]> {
  type Sortable = T & { pinned?: boolean; position?: number };
  const now = Date.now();
  const ordered = data.pages
    .flat()
    .sort(
      (a: Sortable, b: Sortable) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        Number(isSnoozeDue(b, now)) - Number(isSnoozeDue(a, now)) ||
        (b.position ?? 0) - (a.position ?? 0),
    );
  return repaginate(data, ordered);
}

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

/** A position that sorts above every cached note, for a note that moves to the top. */
export function topPosition<T extends WithId>(snapshots: Snapshot<T>[]): number {
  const positions = snapshots.flatMap(
    ([, data]) => data?.pages.flat().map((note) => (note as T & { position?: number }).position ?? 0) ?? [],
  );
  return Math.max(0, ...positions) + POSITION_STEP;
}

function repaginate<T>(data: InfiniteData<T[]>, ordered: T[]): InfiniteData<T[]> {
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

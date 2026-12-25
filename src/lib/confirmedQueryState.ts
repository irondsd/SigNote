import { hashKey, type QueryClient, type DehydratedState, type InfiniteData } from '@tanstack/react-query';
import { rollbackListItem, sortTierList, type Snapshot, type WithId } from '@/lib/queryCache';
import { readTierQueryKey } from '@/lib/tierQueryKey';
import { isTempId } from '@/lib/tempId';
import { isTier } from '@/lib/tiers';

type List = InfiniteData<WithId[]>;
type PendingEdit = {
  snapshots?: Snapshot<WithId>[];
  tempId?: string;
  reordered?: boolean;
  patch?: Partial<WithId>;
};

const temporary = (note: WithId) => isTempId(note._id);

// Older snapshots can contain abandoned optimistic creates. Reuse clean pages.
function withoutTemporaryRows(data: List): List {
  if (!data.pages.some((page) => page.some(temporary))) return data;
  return { ...data, pages: data.pages.map((page) => page.filter((note) => !temporary(note))) };
}

/** Persist confirmed rows without touching live data or changing its freshness.
 * Undo pending edits newest first so overlapping edits unwind in order. */
export function confirmedQueryState(client: QueryClient, state: DehydratedState): DehydratedState {
  const edits = client.getMutationCache().findAll({ status: 'pending' }).reverse();
  const lists = new Map<string, List>();
  if (edits.length) {
    for (const query of state.queries) {
      if (isTier(query.queryKey[0])) lists.set(query.queryHash, query.state.data as List);
    }
  }
  for (const edit of edits) {
    if (!isTier(edit.options.mutationKey?.[0])) continue;
    const context = edit.state.context as PendingEdit | undefined;
    const vars = edit.state.variables as { id?: string } | string | undefined;
    const id = context?.tempId ?? (typeof vars === 'string' ? vars : vars?.id);
    if (!id || !context?.snapshots) continue;

    for (const [key, before] of context.snapshots) {
      if (!before) continue;
      const hash = hashKey(key);
      const current = lists.get(hash);
      if (!current) continue;
      const restored = rollbackListItem(current, before, id, context.patch, context.reordered);
      const resort =
        !readTierQueryKey(key).isSearch &&
        context.patch &&
        ('pinned' in context.patch || 'snoozedUntil' in context.patch);
      lists.set(hash, resort ? sortTierList(restored) : restored);
    }
  }

  const queries = state.queries.map((query) => {
    if (!isTier(query.queryKey[0]) || !query.state.data) return query;
    const current = query.state.data as List;
    const data = withoutTemporaryRows(lists.get(query.queryHash) ?? current);
    return data === current ? query : { ...query, state: { ...query.state, data } };
  });
  return { queries, mutations: [] };
}

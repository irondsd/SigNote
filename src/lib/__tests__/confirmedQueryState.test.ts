import { QueryClient, dehydrate, type InfiniteData } from '@tanstack/react-query';
import { confirmedQueryState } from '../confirmedQueryState';
import { rollbackItem, type Snapshot } from '../queryCache';

type Item = { _id: string; archived: boolean; title: string; position?: number };
const key = ['notes', 'user', 'active'];
const original: Item = { _id: 'one', archived: false, title: 'Confirmed' };
const pages = (items: Item[]): InfiniteData<Item[]> => ({ pages: [items], pageParams: [0] });

function pendingTitle(client: QueryClient, before: Item, title: string) {
  const snapshots: Snapshot<Item>[] = [[key, pages([before])]];
  client.getMutationCache().build(
    client,
    { mutationKey: ['notes'] },
    {
      context: { snapshots, patch: { title } },
      variables: { id: before._id, title },
      data: undefined,
      error: null,
      failureCount: 0,
      failureReason: null,
      isPaused: false,
      status: 'pending',
      submittedAt: Date.now(),
    },
  );
}

it('unwinds overlapping edits newest first while preserving the optimistic UI', () => {
  const client = new QueryClient();
  pendingTitle(client, original, 'First edit');
  pendingTitle(client, { ...original, title: 'First edit' }, 'Pending');
  client.setQueryData(
    key,
    pages([
      { ...original, title: 'Pending' },
      { ...original, _id: 'temp-new', title: 'New' },
    ]),
  );
  const saved = confirmedQueryState(client, dehydrate(client));
  expect((saved.queries[0].state.data as InfiniteData<Item[]>).pages[0]).toEqual([original]);
  expect(client.getQueryData<InfiniteData<Item[]>>(key)!.pages[0][0].title).toBe('Pending');
  expect(saved.mutations).toEqual([]);
  client.clear();
});

it('restores the moved row position on a failed reorder while retaining changes to another row', () => {
  const client = new QueryClient();
  const other = { ...original, _id: 'two', title: 'Other' };
  const snapshots: Snapshot<Item>[] = [[key, pages([original, other])]];
  client.setQueryData(
    key,
    pages([
      { ...other, title: 'Newer edit' },
      { ...original, position: 50 },
    ]),
  );
  rollbackItem(client, snapshots, 'one', { position: 50 }, true);
  expect(client.getQueryData<InfiniteData<Item[]>>(key)!.pages[0].map((row) => row.title)).toEqual([
    'Confirmed',
    'Newer edit',
  ]);
  client.clear();
});

it('reuses unchanged queries without refreshing stale timestamps or clearing invalidation', async () => {
  const client = new QueryClient();
  client.setQueryData(key, pages([original]), { updatedAt: 1234 });
  await client.invalidateQueries({ queryKey: key });
  const snapshot = dehydrate(client);
  const saved = confirmedQueryState(client, snapshot);
  expect(saved.queries[0]).toBe(snapshot.queries[0]);
  expect(saved.queries[0].state).toMatchObject({ dataUpdatedAt: 1234, isInvalidated: true });
  client.clear();
});

it('removes abandoned temporary rows from encrypted lists while preserving pagination', () => {
  const client = new QueryClient();
  const data = { pages: [[original], [{ ...original, _id: 'temp-old' }]], pageParams: [0, 1] };
  client.setQueryData(['seals', 'user', 'active'], data);
  const saved = confirmedQueryState(client, dehydrate(client));
  expect(saved.queries[0].state.data).toEqual({ pages: [[original], []], pageParams: [0, 1] });
  expect(data.pages[1]).toHaveLength(1);
  client.clear();
});

import 'fake-indexeddb/auto';

import { InfiniteQueryObserver, QueryClient } from '@tanstack/react-query';

import { isOnline } from '@/lib/connectivity';
import { NotOnDeviceError } from '@/lib/sync/localPage';
import type { FeedPage } from '@/lib/sync/replica';
import { replica } from '@/lib/sync/stores';
import { trpcClient } from '@/lib/trpcClient';
import { tierQueryOptions } from '../tierPagination';

jest.mock('@/lib/connectivity', () => ({ isOnline: jest.fn() }));
jest.mock('@/lib/trpcClient', () => ({ trpcClient: { notes: { list: { query: jest.fn() } } } }));

/** Lists that start with, or consist of, what this device has. */

const list = trpcClient.notes.list.query as unknown as jest.Mock;
const online = jest.mocked(isOnline);

const note = (index: number, fields = {}) => ({
  _id: `n${String(index).padStart(3, '0')}`,
  title: `note ${index}`,
  content: '',
  archived: false,
  deletedAt: null,
  position: 1000 - index,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  color: null,
  pattern: null,
  pinned: false,
  expiresAt: null,
  burnAfterReading: false,
  snoozedUntil: null,
  tags: [],
  rev: index,
  ...fields,
});

async function fillCopy(notes: ReturnType<typeof note>[], more = false) {
  const state = await replica.begin('u1');
  const changes = notes.map((row) => ({ kind: 'note', id: row._id, note: row }));
  await replica.apply(state!, { changes, cursor: 'c', more, reset: true, generation: 0 } as unknown as FeedPage);
}

let client: QueryClient;
beforeEach(async () => {
  await replica.clear();
  list.mockReset();
  client = new QueryClient();
});
afterEach(() => client.clear());

const pagesOf = (filters = {}) => {
  const options = tierQueryOptions('notes', 'u1', { archived: false, ...filters });
  return {
    fetch: () => client.fetchInfiniteQuery(options),
    ids: () =>
      client
        .getQueryData<{ pages: { _id: string }[][] }>(options.queryKey)
        ?.pages.flat()
        .map(({ _id }) => _id),
  };
};

it('shows the copy at once and then what the server says', async () => {
  online.mockReturnValue(true);
  await fillCopy([note(1), note(2)]);
  let answer!: (rows: unknown[]) => void;
  list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const query = pagesOf();
  await query.fetch();
  expect(query.ids()).toEqual(['n001', 'n002']);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(list).toHaveBeenCalledTimes(1);
  answer([note(3)]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(query.ids()).toEqual(['n003']);
});

it('asks the server first when there is no copy, and for a search', async () => {
  online.mockReturnValue(true);
  list.mockResolvedValue([note(3)]);
  const query = pagesOf();
  await query.fetch();
  expect(query.ids()).toEqual(['n003']);

  await fillCopy([note(1)]);
  const search = pagesOf({ search: 'note' });
  await search.fetch();
  expect(search.ids()).toEqual(['n003']);
  expect(list).toHaveBeenCalledTimes(2);
});

describe('offline', () => {
  beforeEach(() => online.mockReturnValue(false));
  afterEach(() => expect(list).not.toHaveBeenCalled());

  it('pages through the copy', async () => {
    await fillCopy(Array.from({ length: 45 }, (_, index) => note(index)));
    const options = tierQueryOptions('notes', 'u1', { archived: false });
    const observer = new InfiniteQueryObserver(client, options);
    const stop = observer.subscribe(() => undefined);
    await client.fetchInfiniteQuery(options);
    const { data, hasNextPage } = await observer.fetchNextPage();
    stop();
    expect(data?.pages.map((page) => page.length)).toEqual([30, 10]);
    expect(data?.pages[1][0]._id).toBe('n030');
    expect(hasNextPage).toBe(true);
  });

  it('searches the copy', async () => {
    await fillCopy([note(1), note(2, { title: 'milk' }), note(3, { content: '<p>milk</p>' })]);
    const search = pagesOf({ search: 'mil' });
    await search.fetch();
    expect(search.ids()).toEqual(['n002', 'n003']);
  });

  it('says that something is not here, without trying again', async () => {
    await expect(pagesOf().fetch()).rejects.toBeInstanceOf(NotOnDeviceError);
  });

  it('claims that there is nothing only if everything is here', async () => {
    await fillCopy([note(1)], true);
    await expect(pagesOf({ archived: true }).fetch()).rejects.toBeInstanceOf(NotOnDeviceError);
    const active = pagesOf();
    await active.fetch();
    expect(active.ids()).toEqual(['n001']);

    await replica.clear();
    await fillCopy([note(1)]);
    const archive = pagesOf({ archived: true });
    await archive.fetch();
    expect(archive.ids()).toEqual([]);
  });
});

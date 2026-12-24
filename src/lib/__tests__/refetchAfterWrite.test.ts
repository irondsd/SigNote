import { QueryClient, QueryObserver } from '@tanstack/react-query';

import { refetchAfterWrite } from '@/lib/refetchAfterWrite';

const key = ['passkeys', 'user-a'];
let client: QueryClient;
let unsubscribes: (() => void)[];

/** Mounts a query whose responses are released by hand, one per request. */
function mount(queryKey: string[]) {
  const release: ((rows: string[]) => void)[] = [];
  const queryFn = jest.fn(() => new Promise<string[]>((resolve) => release.push(resolve)));
  unsubscribes.push(new QueryObserver(client, { queryKey, queryFn }).subscribe(() => undefined));
  return { queryFn, release };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unsubscribes = [];
});

afterEach(() => {
  unsubscribes.forEach((unsubscribe) => unsubscribe());
  client.clear();
});

it.each(['before', 'after'])('ignores a pre-write first load that lands %s the refetch', async (order) => {
  const { queryFn, release } = mount(key);
  expect(queryFn).toHaveBeenCalledTimes(1);

  const refreshed = refetchAfterWrite(client, key);
  await flush();
  expect(queryFn).toHaveBeenCalledTimes(2);

  if (order === 'before') {
    release[0]([]);
    await flush();
    expect(client.getQueryData(key)).toBeUndefined();
  }
  release[1](['new passkey']);
  await refreshed;
  if (order === 'after') {
    release[0]([]);
    await flush();
  }
  expect(client.getQueryData(key)).toEqual(['new passkey']);
});

it('replaces an in-flight background refetch and keeps the loaded rows meanwhile', async () => {
  const { queryFn, release } = mount(key);
  release[0](['old']);
  await flush();
  void client.refetchQueries({ queryKey: key });
  expect(queryFn).toHaveBeenCalledTimes(2);

  const refreshed = refetchAfterWrite(client, key);
  await flush();
  expect(client.getQueryData(key)).toEqual(['old']);
  release[1](['old']);
  release[2](['old', 'new']);
  await refreshed;
  expect(client.getQueryData(key)).toEqual(['old', 'new']);
});

it('leaves another account’s in-flight query alone', async () => {
  const mine = mount(key);
  const other = mount(['passkeys', 'user-b']);

  const refreshed = refetchAfterWrite(client, key);
  await flush();
  expect(mine.queryFn).toHaveBeenCalledTimes(2);
  expect(other.queryFn).toHaveBeenCalledTimes(1);

  mine.release[1](['a']);
  await refreshed;
  other.release[0](['b']);
  await flush();
  expect(client.getQueryData(key)).toEqual(['a']);
  expect(client.getQueryData(['passkeys', 'user-b'])).toEqual(['b']);
});

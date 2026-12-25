/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider, dehydrate } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { queryCacheStorage } from '@/lib/idb';
import { isOfflineCopyRead } from '@/lib/offlineCopy';
import QueryPersister, { QUERY_DATA_VERSION } from '../QueryPersister';

jest.mock('next-auth/react', () => ({
  useSession: () => ({ status: 'authenticated', data: { user: { id: 'alice' } } }),
}));
jest.mock('@/lib/idb', () => ({
  queryCacheStorage: { getItem: jest.fn(), setItem: jest.fn(), removeItem: jest.fn() },
}));

function mount(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <QueryPersister />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  jest.useRealTimers();
  jest.resetAllMocks();
});

it('discards an IndexedDB restore that finishes after the account leaves', async () => {
  const client = new QueryClient();
  const previous = new QueryClient();
  previous.setQueryData(['private'], 'alice');
  let complete!: (value: string) => void;
  jest.mocked(queryCacheStorage.getItem).mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const view = mount(client);
  expect(queryCacheStorage.getItem).toHaveBeenCalled();
  view.unmount();
  await act(async () => {
    complete(
      JSON.stringify({
        timestamp: Date.now(),
        buster: `${QUERY_DATA_VERSION}:alice`,
        clientState: dehydrate(previous),
      }),
    );
  });
  expect(client.getQueryData(['private'])).toBeUndefined();
  previous.clear();
  client.clear();
});

it('only saves successful reads and drops throttled writes after unmount', async () => {
  jest.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { dehydrate: { shouldDehydrateQuery: () => true } } });
  client.getQueryCache().build(client, { queryKey: ['pending'] });
  client.setQueryData(['saved'], 'initial');
  const view = mount(client);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
  client.setQueryData(['saved'], 'first');
  await jest.advanceTimersByTimeAsync(0);
  const writes = jest.mocked(queryCacheStorage.setItem).mock.calls;
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0][1]).clientState.queries).toMatchObject([
    { queryKey: ['saved'], state: { data: 'first' } },
  ]);
  client.setQueryData(['saved'], 'second');
  view.unmount();
  await jest.advanceTimersByTimeAsync(2000);
  expect(writes).toHaveLength(1);
  client.clear();
});

it('restores a copy written by an earlier release', async () => {
  const client = new QueryClient();
  const previous = new QueryClient();
  previous.setQueryData(['notes'], 'kept');
  jest.mocked(queryCacheStorage.getItem).mockResolvedValue(
    JSON.stringify({
      timestamp: Date.now(),
      // Written out on purpose: a change here drops every device's offline copy.
      buster: '1:alice',
      clientState: dehydrate(previous),
    }),
  );
  expect(isOfflineCopyRead()).toBe(false);
  const view = mount(client);
  await act(async () => undefined);
  expect(client.getQueryData(['notes'])).toBe('kept');
  expect(isOfflineCopyRead()).toBe(true);
  view.unmount();
  expect(isOfflineCopyRead()).toBe(false);
  previous.clear();
  client.clear();
});

it('counts the copy as read when the browser refuses to open it', async () => {
  const client = new QueryClient();
  jest.mocked(queryCacheStorage.getItem).mockRejectedValue(new Error('blocked'));
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const view = mount(client);
  await act(async () => undefined);
  expect(isOfflineCopyRead()).toBe(true);
  view.unmount();
  client.clear();
});

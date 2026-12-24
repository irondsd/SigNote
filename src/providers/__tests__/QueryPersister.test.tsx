/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider, dehydrate } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { queryCacheStorage } from '@/lib/idb';
import QueryPersister from '../QueryPersister';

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
        buster: `${process.env.NEXT_PUBLIC_APP_VERSION ?? ''}:alice`,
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

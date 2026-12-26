/** @jest-environment jsdom */
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

jest.mock('@/lib/trpcClient', () => {
  const tier = () => ({ versions: { list: { query: jest.fn() } } });
  return { trpcClient: { notes: tier(), secrets: tier(), seals: tier() } };
});
jest.mock('@/lib/sync/client', () => ({ addChange: jest.fn() }));
let mockQueues: unknown[] = [];
jest.mock('@/hooks/usePendingChanges', () => ({ useTierQueues: () => mockQueues }));
jest.mock('next-auth/react', () => ({
  useSession: () => ({ status: 'authenticated', data: { user: { id: 'user' } } }),
}));

import { trpcClient } from '@/lib/trpcClient';
import { useVersions } from '@/hooks/useVersions';

const listVersions = trpcClient.notes.versions.list.query as unknown as jest.Mock;
let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  mockQueues = [];
  listVersions.mockReset().mockResolvedValue([]);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => queryClient.clear());

it('forwards the query abort signal to tRPC', async () => {
  renderHook(() => useVersions('notes', 'note-id'), { wrapper });

  await waitFor(() => expect(listVersions).toHaveBeenCalledTimes(1));
  expect(listVersions.mock.calls[0][0]).toEqual({ id: 'note-id' });
  expect(listVersions.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
});

it('lays unsent changes over the history, newest first, and keeps what the server has apart', async () => {
  const version = (id: string, minute: number) => ({
    _id: id,
    title: id,
    content: id,
    createdAt: `2026-01-05T10:0${minute}:00.000Z`,
  });
  listVersions.mockResolvedValue([version('old', 1), version('new', 2)]);
  mockQueues = [
    { noteId: 'other', ops: [] },
    {
      userId: 'user',
      tier: 'notes',
      noteId: 'note-id',
      confirmed: { ...version('note-id', 3), title: 'head', updatedAt: '2026-01-05T10:03:00.000Z', deletedAt: null },
      ops: [
        { id: 'a', kind: 'content', text: { content: 'x' }, keepReplaced: true, editedAt: '2026-01-05T10:03:01.000Z' },
        { id: 'b', kind: 'dropVersion', versionId: 'old' },
      ],
    },
  ];
  const { result } = renderHook(() => useVersions('notes', 'note-id'), { wrapper });
  await waitFor(() => expect(result.current.versions).toBeDefined());
  expect(result.current.versions!.map(({ title }) => title)).toEqual(['head', 'new']);
  expect(result.current.saved!.map(({ title }) => title)).toEqual(['new', 'old']);
});

it('says so if this device cannot get the history', async () => {
  onlineManager.setOnline(false);
  const { result } = renderHook(() => useVersions('notes', 'note-id'), { wrapper });
  await waitFor(() => expect(result.current.isUnavailable).toBe(true));
  onlineManager.setOnline(true);
});

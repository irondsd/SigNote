/** @jest-environment jsdom */
import '@/test/idb';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';

import { setActiveAccountId } from '@/lib/accountScope';
import { isOnline, subscribeConnectivity } from '@/lib/connectivity';
import { showNote } from '@/lib/sync/applyPending';
import { forgetChanges, pendingQueues, pushChanges, startSync } from '@/lib/sync/client';
import { sendOp } from '@/lib/sync/transport';
import type { Answer, PendingOp, Row } from '@/lib/sync/types';
import { tierQueryKey } from '@/lib/tierQueryKey';
import type { CachedNote } from '@/lib/tiers';
import { getQueryClient } from '@/utils/getQueryClient';
import { useCreateNote, useDeleteNote, useTextSource, useUpdateNote } from '../useNoteMutations';

/** The mutations together with the app's own engine, over a server made up here. */

jest.mock('@/lib/analytics', () => ({ capture: jest.fn() }));
jest.mock('@/lib/trpcClient', () => ({ trpcClient: {} }));
jest.mock('@/lib/connectivity', () => ({ isOnline: jest.fn(), subscribeConnectivity: jest.fn() }));
jest.mock('@/lib/sync/transport', () => ({ sendOp: jest.fn() }));
jest.mock('sonner', () => ({ toast: { info: jest.fn(), warning: jest.fn(), error: jest.fn() } }));

const online = isOnline as jest.Mock;
const send = sendOp as unknown as jest.Mock;
const ACTIVE = tierQueryKey('notes', 'u1', { archived: false });
const NOTE = {
  _id: 'a',
  title: 'Note',
  content: 'text',
  archived: false,
  deletedAt: null,
  position: 1000,
  tags: [],
  rev: 4,
  contentRev: 4,
} as unknown as CachedNote;

let rev = 10;
const applied = (_api: unknown, { noteId }: { noteId: string }, op: PendingOp): Promise<Answer> => {
  rev += 1;
  const text = op.kind === 'create' ? op.note : op.kind === 'content' ? op.text : {};
  const note = { ...NOTE, _id: noteId, ...text, rev, contentRev: rev } as Row;
  return Promise.resolve({ outcome: 'applied', reason: null, versionId: null, note });
};
const sentOps = () => send.mock.calls.map(([, , op]) => op as PendingOp);

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={getQueryClient()}>{children}</QueryClientProvider>
);

const connectionListeners = new Set<() => void>();
let stop: () => void;
beforeEach(() => {
  online.mockReturnValue(false);
  send.mockReset().mockImplementation(applied);
  (subscribeConnectivity as jest.Mock).mockImplementation((listener) => {
    connectionListeners.add(listener);
    return () => connectionListeners.delete(listener);
  });
  getQueryClient().setQueryData(ACTIVE, { pages: [[NOTE]], pageParams: [0] });
  setActiveAccountId('u1');
  stop = startSync('u1');
});
afterEach(async () => {
  await forgetChanges('u1');
  stop();
  setActiveAccountId(null);
  getQueryClient().clear();
});

const reconnect = async () => {
  online.mockReturnValue(true);
  await act(async () => connectionListeners.forEach((listener) => listener()));
  await waitFor(() => expect(pendingQueues()).toEqual([]));
};

it('a note made offline is done at once, on top, and sent when the connection returns', async () => {
  const { result } = renderHook(() => useCreateNote('notes'), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ title: 'One', content: '1' });
    await result.current.mutateAsync({ title: 'Two', content: '2' });
  });
  const positions = pendingQueues().map(({ ops: [op] }) => (op.kind === 'create' ? op.note.position : NaN));
  expect(positions[0]).toBeGreaterThan(NOTE.position);
  expect(positions[1]).toBeGreaterThan(positions[0]);
  expect(send).not.toHaveBeenCalled();

  await reconnect();
  expect(sentOps().map((op) => op.kind === 'create' && op.note.title)).toEqual(['One', 'Two']);
});

it('survives closing the app, and never goes out under another account', async () => {
  const { result } = renderHook(() => useCreateNote('notes'), { wrapper });
  await act(async () => void (await result.current.mutateAsync({ title: 'One', content: '1' })));
  stop();
  setActiveAccountId('u2');
  online.mockReturnValue(true);
  stop = startSync('u2');
  await pushChanges();
  expect(pendingQueues()).toEqual([]);
  expect(send).not.toHaveBeenCalled();

  stop();
  setActiveAccountId('u1');
  stop = startSync('u1');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][1]).toMatchObject({ userId: 'u1' });
});

it('edits from one editor follow each other, also across the answer', async () => {
  const { result } = renderHook(() => ({ update: useUpdateNote('notes'), source: useTextSource(NOTE) }), {
    wrapper,
  });
  const save = (content: string) =>
    act(async () => {
      const { update, source } = result.current;
      await update.mutateAsync({ id: 'a', note: NOTE, content, ...source.replace() });
    });
  await save('first');
  await save('second');
  // Never sent, so the second takes the place of the first and its base.
  expect(pendingQueues()[0].ops).toMatchObject([{ kind: 'content', text: { content: 'second' }, base: 4 }]);

  await reconnect();
  const { contentRev } = (await send.mock.results[0].value).note;
  await save('third');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(sentOps()[1]).toMatchObject({ text: { content: 'third' }, base: contentRev });
});

it('keeps several changes of a note in order, and nothing of a note deleted before it was sent', async () => {
  const { result } = renderHook(
    () => ({ create: useCreateNote('notes'), update: useUpdateNote('notes'), remove: useDeleteNote('notes') }),
    {
      wrapper,
    },
  );
  await act(async () => {
    await result.current.update.mutateAsync({ id: 'a', note: NOTE, color: 'red' });
    await result.current.update.mutateAsync({ id: 'a', note: NOTE, pinned: true });
    await result.current.update.mutateAsync({ id: 'a', note: NOTE, snoozedUntil: null });
    const id = await result.current.create.mutateAsync({ title: 'Short-lived', content: '' });
    const { textOp } = showNote(pendingQueues().find(({ noteId }) => noteId === id)!)!;
    await result.current.remove.mutateAsync({ id, note: { ...NOTE, _id: id }, from: { textOp } });
  });
  expect(pendingQueues()).toHaveLength(1);
  await reconnect();
  expect(sentOps().map(({ kind }) => kind)).toEqual(['color', 'meta', 'snooze']);
});

it('says so when this device cannot store the change', async () => {
  const { result } = renderHook(() => useCreateNote('notes'), { wrapper });
  const put = jest.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
  await act(async () => {
    await expect(result.current.mutateAsync({ title: 'One', content: '1' })).rejects.toThrow();
  });
  put.mockRestore();
  expect(toast.error).toHaveBeenCalledWith('Failed to create note', expect.anything());
  expect(pendingQueues()).toEqual([]);
});

/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';

import { isOnline } from '@/lib/connectivity';
import { forgetChanges, pendingQueues, pushChanges } from '@/lib/sync/client';
import { useSignOutGuard } from '../useSignOutGuard';

const mockNoTags: unknown[] = [];
jest.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'u1' } } }) }));
jest.mock('sonner', () => ({ toast: { info: jest.fn() } }));
jest.mock('@/lib/connectivity', () => ({ isOnline: jest.fn() }));
jest.mock('@/lib/sync/client', () => ({
  pendingQueues: jest.fn(),
  hasUnsentChanges: () => jest.requireMock('@/lib/sync/client').pendingQueues().length > 0,
  pendingTags: () => mockNoTags,
  pushChanges: jest.fn(),
  forgetChanges: jest.fn(),
  subscribePending: () => () => undefined,
}));

const pending = pendingQueues as jest.Mock;
const push = pushChanges as jest.Mock;
const forget = forgetChanges as jest.Mock;
const signOut = jest.fn();

const NOTHING: unknown[] = [];
const UNSENT = [{ tier: 'notes', noteId: 'n', ops: [{ state: 'queued', failures: 1 }] }];

function Screen() {
  const { guardSignOut, signOutDialog } = useSignOutGuard();
  return (
    <>
      <button onClick={() => guardSignOut(signOut)}>Sign out</button>
      {signOutDialog}
    </>
  );
}

const click = async (name: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name })));
};

beforeEach(async () => {
  jest.clearAllMocks();
  (isOnline as jest.Mock).mockReturnValue(true);
  pending.mockReturnValue(UNSENT);
  push.mockResolvedValue(undefined);
  forget.mockResolvedValue(undefined);
  render(<Screen />);
});

it('does not stand in the way when all is sent', async () => {
  pending.mockReturnValue(NOTHING);
  await click('Sign out');
  expect(signOut).toHaveBeenCalled();
});

it('stays signed in without a connection', async () => {
  (isOnline as jest.Mock).mockReturnValue(false);
  await click('Sign out');
  expect(signOut).not.toHaveBeenCalled();
  expect(toast.info).toHaveBeenCalled();
});

it('sends first', async () => {
  push.mockImplementation(async () => void pending.mockReturnValue(NOTHING));
  await click('Sign out');
  expect(signOut).not.toHaveBeenCalled();
  await click('Send and sign out');
  await waitFor(() => expect(signOut).toHaveBeenCalled());
});

it('stays signed in when sending fails, until told to discard', async () => {
  await click('Sign out');
  await click('Send and sign out');
  expect(await screen.findByText(/Sending did not work/)).toBeTruthy();
  expect(signOut).not.toHaveBeenCalled();
  expect(forget).not.toHaveBeenCalled();

  await click('Discard and sign out');
  await waitFor(() => expect(signOut).toHaveBeenCalled());
  expect(forget).toHaveBeenCalledWith('u1');
});

it('can be called off', async () => {
  await click('Sign out');
  await click('Stay signed in');
  expect(screen.queryByTestId('sign-out-dialog')).toBeNull();
  expect(signOut).not.toHaveBeenCalled();
});

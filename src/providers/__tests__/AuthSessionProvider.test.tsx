/** @jest-environment jsdom */
import { act, render, screen } from '@testing-library/react';
import { useSession } from 'next-auth/react';

import { queryCacheStorage } from '@/lib/idb';
import { removeAllVaults } from '@/lib/otpStore';
import { AuthSessionProvider } from '../AuthSessionProvider';

// `next-auth` itself is real here: how it reacts to a failed check is the point.
jest.mock('@/lib/idb', () => ({ queryCacheStorage: { removeItem: jest.fn(async () => undefined) } }));
jest.mock('@/lib/otpStore', () => ({ removeAllVaults: jest.fn(async () => undefined) }));
jest.mock('@/lib/encryptionMaterialStore', () => ({ clearAllStoredMaterial: jest.fn(async () => undefined) }));
jest.mock('@/components/DesktopAuthCallbackHandler/DesktopAuthCallbackHandler', () => ({
  DesktopAuthCallbackHandler: () => null,
}));
let logoutElsewhere: (message: { preserveDraft: boolean }) => void = () => undefined;
jest.mock('@/lib/logoutChannel', () => ({
  onLogoutElsewhere: (listener: typeof logoutElsewhere) => {
    logoutElsewhere = listener;
    return () => undefined;
  },
}));

type Server = 'signed-in' | 'signed-out' | 'error' | 'unreachable';
let server: Server;
const json = (status: number, body: unknown) =>
  ({ ok: status < 400, status, json: async () => body, headers: { get: () => '1' }, url: '' }) as unknown as Response;

const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // next-auth reports the failure itself and does not handle this one failing too.
  if (url.includes('/api/auth/_log')) return json(200, {});
  if (server === 'unreachable') throw new TypeError('Failed to fetch');
  if (url.includes('/api/auth/csrf')) return json(200, { csrfToken: 'token' });
  if (url.includes('/api/auth/signout')) {
    if (init?.method?.toUpperCase() === 'POST') server = 'signed-out';
    return json(200, { url: '/' });
  }
  if (!url.includes('/api/auth/session')) return json(200, {});
  if (server === 'error') return json(500, { message: 'broken' });
  return json(200, server === 'signed-in' ? { user: { id: 'alice', name: 'Alice' }, expires: '2099-01-01' } : {});
});

function Probe() {
  const { status, data } = useSession();
  return <span data-testid="session">{`${status}:${data?.user?.id ?? ''}`}</span>;
}

const session = () => screen.getByTestId('session').textContent;
const wait = (ms = 0) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const purged = () => jest.mocked(queryCacheStorage.removeItem).mock.calls.length > 0;

/** Makes `next-auth` check the session again, as returning to the tab does. */
const comeBack = () => act(async () => void document.dispatchEvent(new Event('visibilitychange')));

const open = async (initially: Server) => {
  server = initially;
  render(
    <AuthSessionProvider>
      <Probe />
    </AuthSessionProvider>,
  );
  await wait();
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('deletes the account data once the server says nobody is signed in', async () => {
  await open('signed-out');
  expect(session()).toBe('unauthenticated:');
  expect(queryCacheStorage.removeItem).toHaveBeenCalledWith('signote-query-cache');
  expect(removeAllVaults).toHaveBeenCalled();
});

it.each(['error', 'unreachable'] as const)(
  'keeps the session and the data when the check ends in: %s',
  async (failure) => {
    await open('signed-in');
    expect(session()).toBe('authenticated:alice');

    server = failure;
    await wait(1_000);
    await comeBack();
    await wait(60_000);
    expect(session()).toBe('authenticated:alice');
    expect(purged()).toBe(false);

    server = 'signed-in';
    await wait(60_000);
    expect(session()).toBe('authenticated:alice');
    expect(purged()).toBe(false);
  },
);

it.each(['error', 'unreachable'] as const)('deletes nothing when the very first check ends in: %s', async (failure) => {
  await open(failure);
  await wait(60_000);
  expect(session()).toBe('unauthenticated:');
  expect(purged()).toBe(false);

  // …and picks the session up by itself, without a reload.
  server = 'signed-in';
  await wait(60_000);
  expect(session()).toBe('authenticated:alice');
  expect(purged()).toBe(false);
});

it('ends the session when a check that failed is answered with "signed out" later', async () => {
  await open('signed-in');
  server = 'error';
  await wait(1_000);
  await comeBack();
  await wait(5_000);
  expect(session()).toBe('authenticated:alice');

  server = 'signed-out';
  await wait(60_000);
  expect(session()).toBe('unauthenticated:');
  expect(purged()).toBe(true);
});

it('signs out and deletes the data when another tab signed out', async () => {
  await open('signed-in');
  await act(async () => logoutElsewhere({ preserveDraft: false }));
  await wait(100);
  expect(session()).toBe('unauthenticated:');
  expect(purged()).toBe(true);
});

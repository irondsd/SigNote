const nextAuthHandler = jest.fn(async () => NextResponse.json({ user: { id: 'u1' } }));

jest.mock('next-auth', () => ({ __esModule: true, default: jest.fn(() => nextAuthHandler) }));
jest.mock('next-auth/jwt', () => ({ getToken: jest.fn() }));
jest.mock('@/config/auth', () => ({ authOptions: {} }));
jest.mock('@/controllers/authSessions', () => ({
  ...jest.requireActual('@/controllers/authSessions'),
  readSessionValidation: jest.fn(),
  touchSession: jest.fn(),
  upsertSessionIfMissing: jest.fn(),
}));
jest.mock('@/db/encryptionState', () => ({
  VaultConflictError: class VaultConflictError extends Error {},
  withRequestGeneration: (_header: string | null, fn: () => Promise<unknown>) => fn(),
}));

import { getToken } from 'next-auth/jwt';
import { NextRequest, NextResponse } from 'next/server';

import { readSessionValidation } from '@/controllers/authSessions';

import { GET } from '../[...nextauth]/route';

const mockGetToken = getToken as jest.MockedFunction<typeof getToken>;
const mockFindSession = readSessionValidation as jest.MockedFunction<typeof readSessionValidation>;
const liveRow = (over: Partial<NonNullable<Validation['row']>> = {}) => ({
  userId: 'u1',
  client: 'web' as const,
  updatedAt: new Date(),
  expiresAt: new Date(Date.now() + 1000_000),
  revokedAt: null,
  ...over,
});

type Validation = Awaited<ReturnType<typeof readSessionValidation>>;
function mockSession(row: Validation['row'], state: Validation['state'] = { sessionEpoch: 0, survivingSid: null }) {
  mockFindSession.mockResolvedValueOnce({ row, state });
}

beforeEach(() => {
  mockGetToken.mockReset();
  mockFindSession.mockReset();
  nextAuthHandler.mockClear();
});

function setToken(token: Record<string, unknown> | null) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mockGetToken.mockResolvedValue(token as any);
}

/** A session request carrying the two cookie shapes NextAuth may have written. */
function sessionReq(): NextRequest {
  return new NextRequest('http://localhost/api/auth/session', {
    headers: { cookie: 'next-auth.session-token.0=aaa; next-auth.session-token.1=bbb; other=keep' },
  });
}

const call = (req: NextRequest) => GET(req, { params: Promise.resolve({ nextauth: ['session'] }) });
const callError = (req: NextRequest) => GET(req, { params: Promise.resolve({ nextauth: ['error'] }) });

const cleared = (res: NextResponse) =>
  res.cookies
    .getAll()
    .filter((c) => c.value === '' && c.maxAge === 0)
    .map((c) => c.name)
    .sort();

it('keeps a callback exception out of the error redirect header', async () => {
  const req = new NextRequest('http://localhost/api/auth/error?error=Failed%20query%3A%0Aparams%3A%20google');
  const res = await callError(req);
  expect(res.status).toBe(307);
  expect(res.headers.get('location')).toBe('http://localhost/auth/error?error=Callback');
  expect(nextAuthHandler).not.toHaveBeenCalled();
});

it('lets NextAuth handle a normal error code', async () => {
  await callError(new NextRequest('http://localhost/api/auth/error?error=OAuthCallback'));
  expect(nextAuthHandler).toHaveBeenCalled();
});

describe('GET /api/auth/session', () => {
  // The endpoint that used to keep a sid-less JWT alive by re-issuing its
  // cookie. Nothing can revoke such a token, so ending it here is the only
  // exit — and it must not reach NextAuth, which would roll the cookie forward.
  it('returns the signed-out shape and clears cookies for a sid-less token', async () => {
    setToken({ sub: 'u1' });
    const res = await call(sessionReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(cleared(res)).toEqual(['next-auth.session-token.0', 'next-auth.session-token.1']);
    expect(nextAuthHandler).not.toHaveBeenCalled();
    // Never consulted: there is no sid to look up.
    expect(mockFindSession).not.toHaveBeenCalled();
  });

  it('returns the signed-out shape and clears cookies for a revoked sid', async () => {
    setToken({ sub: 'u1', sid: 'sid1' });
    mockSession(liveRow({ revokedAt: new Date() }));
    const res = await call(sessionReq());
    expect(await res.json()).toEqual({});
    expect(cleared(res)).toEqual(['next-auth.session-token.0', 'next-auth.session-token.1']);
    expect(nextAuthHandler).not.toHaveBeenCalled();
  });

  it('clears cookies for an expired session row', async () => {
    setToken({ sub: 'u1', sid: 'sid1' });
    mockSession(liveRow({ expiresAt: new Date(Date.now() - 1000) }));
    const res = await call(sessionReq());
    expect(await res.json()).toEqual({});
    expect(nextAuthHandler).not.toHaveBeenCalled();
  });

  it('clears cookies for a stale epoch token before NextAuth can refresh it', async () => {
    setToken({ sub: 'u1', sid: 'sid1', sessionEpoch: 1 });
    mockSession(liveRow(), { sessionEpoch: 2, survivingSid: 'keep' });
    const res = await call(sessionReq());
    expect(await res.json()).toEqual({});
    expect(cleared(res)).toEqual(['next-auth.session-token.0', 'next-auth.session-token.1']);
    expect(nextAuthHandler).not.toHaveBeenCalled();
  });

  it('keeps the durable survivor usable through the session endpoint', async () => {
    setToken({ sub: 'u1', sid: 'sid1', sessionEpoch: 1 });
    mockSession(liveRow(), { sessionEpoch: 2, survivingSid: 'sid1' });
    await call(sessionReq());
    expect(nextAuthHandler).toHaveBeenCalled();
  });

  it('delegates to NextAuth while the row has not been lazily created yet', async () => {
    setToken({ sub: 'u1', sid: 'sid1' });
    mockSession(null);
    const res = await call(sessionReq());
    expect(nextAuthHandler).toHaveBeenCalled();
    expect(await res.json()).toEqual({ user: { id: 'u1' } });
  });

  it('delegates to NextAuth for a live session', async () => {
    setToken({ sub: 'u1', sid: 'sid1' });
    mockSession(liveRow());
    await call(sessionReq());
    expect(nextAuthHandler).toHaveBeenCalled();
  });

  it('delegates to NextAuth when there is no token at all', async () => {
    setToken(null);
    await call(sessionReq());
    expect(nextAuthHandler).toHaveBeenCalled();
    expect(mockFindSession).not.toHaveBeenCalled();
  });

  it('leaves non-session routes alone', async () => {
    setToken({ sub: 'u1' });
    const req = new NextRequest('http://localhost/api/auth/csrf');
    await GET(req, { params: Promise.resolve({ nextauth: ['csrf'] }) });
    expect(nextAuthHandler).toHaveBeenCalled();
  });
});

import { type NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';

import {
  linkIdentity,
  ConflictEncryptedDataError,
  AccountMergeCollisionError,
  AlreadyLinkedError,
} from '@/controllers/identities';
import { RouteAuthError, authenticateRequest } from '@/server/auth/routeAuth';
import { fetchGoogleUser } from '../googleUser';
import { LINK_STATE_COOKIE, LINK_STATE_PURPOSE, linkNonceMatches } from '../utils';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  if (searchParams.get('error') || !code || !state) return toProfile('link_error=cancelled');

  const secret = process.env.NEXTAUTH_SECRET;
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!secret || !clientId || !clientSecret) return toProfile('link_error=server_error');

  let userId: string;
  try {
    userId = await userFromState(req, state, secret);
  } catch {
    return clearLinkCookie(toProfile('link_error=invalid_state'));
  }

  const googleUser = await fetchGoogleUser({ code, clientId, clientSecret });
  if (!googleUser) return toProfile('link_error=server_error');

  try {
    const { id, ...profile } = googleUser;
    await linkIdentity(userId, 'google', id, profile);
    return clearLinkCookie(toProfile('linked=google'));
  } catch (err) {
    return clearLinkCookie(toProfile(`link_error=${linkErrorCode(err)}`));
  }
}

/** The account the flow was started for, once this browser is proved to be the one that started it. */
async function userFromState(req: NextRequest, state: string, secret: string): Promise<string> {
  // Verify state JWT, then prove this is the browser that started the flow.
  // The state alone is not enough: it rides in a URL the initiating user can
  // hand to anyone, so accepting it on its own let an attacker have a victim's
  // Google account linked to the attacker's SigNote account.
  const { payload } = await jwtVerify(state, new TextEncoder().encode(secret));
  const userId = payload.userId as string;
  if (!userId) throw new Error('No userId in state');
  if (payload.purpose !== LINK_STATE_PURPOSE) throw new Error('Wrong state purpose');

  const nonce = req.cookies.get(LINK_STATE_COOKIE)?.value;
  if (!nonce || typeof payload.nonce !== 'string' || !linkNonceMatches(nonce, payload.nonce)) {
    throw new Error('State does not match this browser');
  }

  // …and that the browser is still signed in as the user the state names. The
  // cookie above proves same-browser; this proves same-account, so a stale flow
  // cannot land an identity on an account the visitor has since left.
  const { userId: sessionUserId } = await authenticateRequest(req);
  if (sessionUserId !== userId) throw new RouteAuthError(401, 'Unauthorized');
  return userId;
}

function linkErrorCode(err: unknown): string {
  if (err instanceof ConflictEncryptedDataError) return 'encrypted_data';
  if (err instanceof AccountMergeCollisionError) return 'merge_collision';
  if (err instanceof AlreadyLinkedError) return 'already_linked';
  return 'server_error';
}

/** The nonce is single-use, so it goes whichever way the round trip ended. */
function clearLinkCookie(res: NextResponse): NextResponse {
  res.cookies.set(LINK_STATE_COOKIE, '', { path: '/', maxAge: 0 });
  return res;
}

function toProfile(query: string): NextResponse {
  const base =
    process.env.NEXTAUTH_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:5000');
  return NextResponse.redirect(`${base}/profile?${query}`);
}

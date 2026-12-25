/** What the server says about this browser's session; `unknown` when it said nothing usable. */
export type SessionAnswer = 'signed-in' | 'signed-out' | 'unknown';

/**
 * Asks the question `next-auth` cannot answer. Its client reports "no session"
 * for every failure alike: signed out, a crashed server, no network. Only the
 * first of those may cost the user the data on this device.
 */
export async function checkSession(): Promise<SessionAnswer> {
  try {
    const response = await fetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) return 'unknown';
    const session: unknown = await response.json();
    if (typeof session !== 'object' || session === null || Array.isArray(session)) return 'unknown';
    return Object.keys(session).length > 0 ? 'signed-in' : 'signed-out';
  } catch {
    return 'unknown';
  }
}

/**
 * Makes `next-auth` read the session again in this tab. Once it has concluded
 * "no session" it ignores focus and polling, and listens only for the storage
 * event another tab sends after signing in.
 */
export function refetchSession(): void {
  window.dispatchEvent(
    new StorageEvent('storage', {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'getSession' } }),
    }),
  );
}

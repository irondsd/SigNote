'use client';

import { useEffect, useMemo, useState, type FC, type ReactNode } from 'react';
import type { Session } from 'next-auth';
import { SessionContext, useSession, type SessionContextValue } from 'next-auth/react';

import { isOnline, subscribeConnectivity } from '@/lib/connectivity';
import { checkSession, refetchSession } from '@/lib/sessionCheck';

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

type SteadySessionProps = {
  /** Runs when the server has confirmed there is no session, never on a guess. */
  onSignedOut: () => void;
  children: ReactNode;
};

/**
 * Keeps a failed session check from looking like a sign-out.
 *
 * `next-auth` turns "unauthenticated" whenever it gets no usable answer. Here
 * that is only a reason to ask the server directly. Until it confirms, a session
 * this tab already knew stays in place, and nothing on the device is deleted. A
 * tab that knew none shows the signed-out page meanwhile, having nobody to show.
 */
export const SteadySession: FC<SteadySessionProps> = ({ onSignedOut, children }) => {
  const reported = useSession() as SessionContextValue;
  const [known, setKnown] = useState<Session | null>(null);
  const [signedOut, setSignedOut] = useState(false);

  if (reported.status === 'authenticated') {
    if (known !== reported.data) setKnown(reported.data);
    if (signedOut) setSignedOut(false);
  }

  const inDoubt = reported.status === 'unauthenticated' && !signedOut;

  useEffect(() => {
    if (!inDoubt) return;
    let stopped = false;
    let asking = false;
    let delay = FIRST_RETRY_MS;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const ask = async () => {
      if (asking) return;
      asking = true;
      clearTimeout(retry);
      const answer = await checkSession();
      asking = false;
      if (stopped) return;
      if (answer === 'signed-out') {
        setKnown(null);
        setSignedOut(true);
        return;
      }
      // Ends this effect if it succeeds; asked again below in case it does not.
      if (answer === 'signed-in') refetchSession();
      retry = setTimeout(() => void ask(), delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') void ask();
    };
    const unsubscribe = subscribeConnectivity(() => {
      if (isOnline()) void ask();
    });
    document.addEventListener('visibilitychange', onVisible);
    void ask();

    return () => {
      stopped = true;
      clearTimeout(retry);
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [inDoubt]);

  // In an effect, so that whatever was still writing account data for the
  // session has been told to stop by the same render.
  useEffect(() => {
    if (signedOut) onSignedOut();
  }, [signedOut, onSignedOut]);

  const value = useMemo<SessionContextValue>(
    () => (inDoubt && known ? { status: 'authenticated', data: known, update: reported.update } : reported),
    [inDoubt, known, reported],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
};

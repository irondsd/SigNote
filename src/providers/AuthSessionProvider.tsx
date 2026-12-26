'use client';

import { type FC, type ReactNode, useEffect } from 'react';
import { SessionProvider, signOut, useSession } from 'next-auth/react';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { queryCacheStorage } from '@/lib/idb';
import { clearDraft } from '@/lib/draft';
import { noteDeliberateSignOut } from '@/lib/authRedirect';
import { onLogoutElsewhere } from '@/lib/logoutChannel';
import { DesktopAuthCallbackHandler } from '@/components/DesktopAuthCallbackHandler/DesktopAuthCallbackHandler';
import { rememberLastSignInMethod } from '@/lib/lastSignInMethod';
import { keepOtpKeysForChanges } from '@/lib/otp/pending';
import { removeAllVaults } from '@/lib/otpStore';
import { forgetMaterialInUse } from '@/lib/encryptionMaterial';
import { checkSession } from '@/lib/sessionCheck';
import { clearMaterialAfterSignOut } from '@/lib/sync/client';
import { forgetCopy } from '@/lib/sync/stores';
import { SteadySession } from './SteadySession';

type AuthSessionProviderProps = {
  children: ReactNode;
};

/**
 * The service worker's runtime caches are account data too: `apis` holds every
 * tRPC GET it has seen — note bodies, and the `serverShare` half of the
 * encryption key — and they outlive the credentials that fetched them, so a
 * signed-out device still answered those reads from disk.
 *
 * The precache is exempt: it is the static app shell, identical for everyone.
 */
async function purgeAccountCaches(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => !name.startsWith('serwist-precache')).map((name) => caches.delete(name)));
  } catch {
    // Storage can be unavailable (private mode, blocked site data); sign-out
    // must complete regardless.
  }
}

/**
 * Account data leaves the device with the session, once the server has said the
 * session is over (see `SteadySession`).
 *
 * Drafts stay: an expired session may be the very reason a save failed, so
 * deleting them here would turn an auth failure into data loss. They go only
 * after a confirmed save or an explicit discard.
 */
function purgeAccountData(): void {
  void queryCacheStorage.removeItem('signote-query-cache').catch(() => undefined);
  void forgetCopy().catch(() => undefined);
  void keepOtpKeysForChanges()
    .catch(() => undefined)
    .then(removeAllVaults)
    .catch(() => undefined);
  void purgeAccountCaches();
  forgetMaterialInUse();
  void clearMaterialAfterSignOut().catch(() => undefined);
}

function SessionEffects() {
  const { data: session, status } = useSession();
  useEffect(() => {
    if (status === 'authenticated' && session?.authProvider) {
      rememberLastSignInMethod(session.authProvider);
    }
  }, [session?.authProvider, status]);
  useEffect(() => {
    // On a first visit the session is read before the service worker takes over,
    // so nothing keeps it for a reload without a connection. Read it once more.
    if (status !== 'authenticated' || !('serviceWorker' in navigator)) return;
    const worker = navigator.serviceWorker;
    if (worker.controller) return;
    const keepSession = () => void checkSession();
    worker.addEventListener('controllerchange', keepSession, { once: true });
    return () => worker.removeEventListener('controllerchange', keepSession);
  }, [status]);
  useEffect(() => {
    return onLogoutElsewhere(({ preserveDraft }) => {
      if (!preserveDraft) clearDraft();
      // This tab's own in-flight requests now come back 401. Without this they
      // would announce a second logout, back at whoever signs in next.
      noteDeliberateSignOut();
      signOut({ redirect: false });
    });
  }, []);
  return null;
}

export const AuthSessionProvider: FC<AuthSessionProviderProps> = ({ children }) => {
  const isOnline = useOnlineStatus();
  return (
    <SessionProvider refetchOnWindowFocus={isOnline}>
      <SteadySession onSignedOut={purgeAccountData}>
        <SessionEffects />
        <DesktopAuthCallbackHandler />
        {children}
      </SteadySession>
    </SessionProvider>
  );
};

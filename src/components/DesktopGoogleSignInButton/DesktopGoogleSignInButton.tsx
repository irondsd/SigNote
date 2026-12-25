'use client';

import { useEffect, useState } from 'react';
import posthog from '@/lib/analytics';
import { GoogleIcon } from '@/components/icons/SignInIcons';
import { SignInMethodButton } from '@/components/SignInMethodButton/SignInMethodButton';
import { getDesktopBridge } from '@/lib/desktop';
import { beginDesktopAuth, DesktopAuthError } from '@/lib/desktopAuth';
import { onDesktopAuthUiEvent } from '@/lib/desktopAuthEvents';
import s from './DesktopGoogleSignInButton.module.scss';

type BrowserLoginState = 'idle' | 'opening' | 'waiting' | 'exchanging' | 'error';

const LABELS: Record<BrowserLoginState, string> = {
  idle: 'Continue with Google',
  opening: 'Opening browser…',
  waiting: 'Waiting for browser…',
  exchanging: 'Completing sign-in…',
  error: 'Try opening browser again',
};

const BROWSER_FAILED = "SigNote couldn't open your browser. Please try again.";

export function DesktopGoogleSignInButton({ isLastUsed = false }: { isLastUsed?: boolean }) {
  const [state, setState] = useState<BrowserLoginState>('idle');
  const [errorMessage, setErrorMessage] = useState(BROWSER_FAILED);

  useEffect(
    () =>
      onDesktopAuthUiEvent((event) => {
        if (event.state === 'exchanging') setState('exchanging');
        if (event.state === 'error') {
          setErrorMessage(event.message);
          setState('error');
        }
      }),
    [],
  );

  const startBrowserLogin = async () => {
    const bridge = getDesktopBridge();
    if (!bridge) {
      setState('error');
      return;
    }

    setState('opening');
    posthog.capture('sign_in_started', { method: 'google', client: 'desktop' });

    try {
      const loginUrl = await beginDesktopAuth();
      await bridge.startBrowserLogin(loginUrl);
      setState('waiting');
    } catch (error) {
      posthog.capture('sign_in_failed', { method: 'google', client: 'desktop', reason: 'browser_open_failed' });
      setErrorMessage(error instanceof DesktopAuthError ? error.message : BROWSER_FAILED);
      setState('error');
    }
  };

  const isPending = state === 'opening' || state === 'waiting' || state === 'exchanging';

  return (
    <div className={s.container} aria-busy={isPending}>
      <SignInMethodButton
        onClick={startBrowserLogin}
        disabled={isPending}
        busy={isPending}
        data-testid="desktop-google-sign-in-btn"
        icon={<GoogleIcon />}
        isLastUsed={isLastUsed}
      >
        {LABELS[state]}
      </SignInMethodButton>

      {state === 'waiting' && (
        <p className={s.message} role="status" aria-live="polite">
          Finish signing in in your browser, then return to SigNote.
        </p>
      )}
      {state === 'exchanging' && (
        <p className={s.message} role="status" aria-live="polite">
          Securely completing your desktop session…
        </p>
      )}
      {state === 'error' && (
        <p className={s.error} role="alert">
          {errorMessage}
        </p>
      )}
    </div>
  );
}

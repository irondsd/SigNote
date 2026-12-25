'use client';

import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { signIn } from 'next-auth/react';
import posthog from '@/lib/analytics';

import { trpcClient } from '@/lib/trpcClient';

export { browserSupportsWebAuthn };

/**
 * The server's options are WebAuthn JSON already. Only tRPC's view of them
 * differs: it describes the `prf` extension's buffers, which we never send, as
 * if they had been serialized.
 */
export const creationOptions = (options: unknown) => options as PublicKeyCredentialCreationOptionsJSON;
const requestOptions = (options: unknown) => options as PublicKeyCredentialRequestOptionsJSON;

export type PasskeyAuthOutcome = 'success' | 'cancelled' | 'failed';

export async function signInWithPasskey(): Promise<PasskeyAuthOutcome> {
  if (!browserSupportsWebAuthn()) return 'failed';
  posthog.capture('sign_in_started', { method: 'passkey', client: 'web' });

  try {
    const optionsJSON = requestOptions(await trpcClient.passkeys.signInOptions.mutate());
    const assertion = await startAuthentication({ optionsJSON });
    const result = await signIn('passkey', {
      assertion: JSON.stringify(assertion),
      client: 'web',
      redirect: false,
    });
    if (result?.error) {
      posthog.capture('sign_in_failed', { method: 'passkey', client: 'web' });
      return 'failed';
    }
    posthog.capture('sign_in_completed', { method: 'passkey', client: 'web' });
    return 'success';
  } catch (error) {
    // SimpleWebAuthn preserves the native DOMException name on its wrapper,
    // but the wrapper is an Error rather than a DOMException itself.
    const cancelled = error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError');
    posthog.capture('sign_in_failed', {
      method: 'passkey',
      client: 'web',
      reason: cancelled ? 'cancelled' : 'ceremony_failed',
    });
    return cancelled ? 'cancelled' : 'failed';
  }
}

export async function signUpWithPasskey(): Promise<PasskeyAuthOutcome> {
  if (!browserSupportsWebAuthn()) return 'failed';
  posthog.capture('sign_in_started', { method: 'passkey', client: 'web', flow: 'sign_up' });

  try {
    const optionsJSON = creationOptions(await trpcClient.passkeys.signUpOptions.mutate());
    const registration = await startRegistration({ optionsJSON });
    const result = await signIn('passkey', {
      registration: JSON.stringify(registration),
      client: 'web',
      redirect: false,
    });
    if (result?.error) {
      posthog.capture('sign_in_failed', { method: 'passkey', client: 'web', flow: 'sign_up' });
      return 'failed';
    }
    posthog.capture('sign_in_completed', { method: 'passkey', client: 'web', flow: 'sign_up' });
    return 'success';
  } catch (error) {
    const cancelled = error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError');
    posthog.capture('sign_in_failed', {
      method: 'passkey',
      client: 'web',
      flow: 'sign_up',
      reason: cancelled ? 'cancelled' : 'ceremony_failed',
    });
    return cancelled ? 'cancelled' : 'failed';
  }
}

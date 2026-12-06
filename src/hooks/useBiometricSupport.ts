'use client';

import { useEffect, useState } from 'react';

import { isBiometricUnlockSupported } from '@/lib/otpBiometric';

/**
 * Whether this device can lock the Authenticator behind Face ID / Touch ID /
 * fingerprint. False until the (async) check answers, so the option appears
 * rather than disappears.
 */
export function useBiometricSupport(): boolean {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void isBiometricUnlockSupported().then((ok) => {
      if (!cancelled) setSupported(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return supported;
}

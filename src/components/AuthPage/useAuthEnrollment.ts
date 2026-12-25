import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { useEncryption } from '@/contexts/EncryptionContext';
import { useOtpVault } from '@/contexts/OtpVaultContext';
import { useEncryptionGuard } from '@/hooks/useEncryptionGuard';
import { deriveOtpVaultKeyBits } from '@/lib/crypto';
import type { BiometricWrap } from '@/lib/otpBiometric';

/** Trusting this device with the vault key, with or without biometrics. */
export function useAuthEnrollment() {
  const vault = useOtpVault();
  const { softLock } = useEncryption();
  const { execute, passphraseDialog, isMekAvailable } = useEncryptionGuard();

  /** The raw vault key while a passkey is being tied to it. Held only for the
   *  length of `BiometricSetup`, and zeroed when it ends either way. */
  const [biometricKeyBits, setBiometricKeyBits] = useState<Uint8Array | null>(null);
  const biometricKeyBitsRef = useRef<Uint8Array | null>(null);
  biometricKeyBitsRef.current = biometricKeyBits;
  useEffect(
    () => () => {
      biometricKeyBitsRef.current?.fill(0);
    },
    [],
  );

  const cancelBiometrics = () => {
    biometricKeyBits?.fill(0);
    setBiometricKeyBits(null);
  };

  const completeBiometrics = async (wrap: BiometricWrap) => {
    if (!biometricKeyBits) return;
    await vault.enrollWithBiometrics(biometricKeyBits, wrap);
    cancelBiometrics();
    toast.success('Codes on this device now need biometrics to open.');
  };

  /**
   * First half of "Trust with biometrics": the passphrase (only if Secrets are
   * locked) yields the MEK, and from it the raw vault key. The passkey half
   * runs in `BiometricSetup`, behind its own tap — iOS will not start WebAuthn
   * at the end of a PBKDF2 run, however it began.
   */
  const startBiometrics = () => {
    const restoreSoftLock = !isMekAvailable;
    return execute(async (mek) => {
      try {
        setBiometricKeyBits(await deriveOtpVaultKeyBits(mek));
      } finally {
        if (restoreSoftLock) softLock();
      }
    });
  };

  // Profile's "Require biometrics" switch lands here as /auth?biometric=on, since
  // turning it on needs the MEK and only this section has the passphrase guard.
  const biometricRequested = useRef(false);
  useEffect(() => {
    if (biometricRequested.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('biometric') !== 'on') return;
    if (vault.phase === 'loading') return;
    biometricRequested.current = true;
    params.delete('biometric');
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    if (vault.phase === 'ready' && vault.trusted && !vault.biometric) void startBiometrics();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.phase, vault.trusted, vault.biometric]);

  const enroll = (trust: boolean) => {
    // If Auth had to ask for the passphrase, retain only the device share after
    // enrollment. That gives the next Secrets visit the normal soft-lock UX
    // without leaving every Secret rendered in plaintext merely because the
    // user set up Auth. A vault that was already unlocked stays unlocked.
    const restoreSoftLock = !isMekAvailable;

    // Reuses the MEK when Secrets/Seals are already unlocked, and prompts for
    // the passphrase only when they are not.
    return execute(async (mek) => {
      try {
        await vault.enroll(mek, { trust });
      } finally {
        if (restoreSoftLock) softLock();
      }
    });
  };

  return { enroll, startBiometrics, completeBiometrics, cancelBiometrics, biometricKeyBits, passphraseDialog };
}

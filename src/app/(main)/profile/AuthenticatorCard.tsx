import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldOff } from 'lucide-react';
import { toast } from 'sonner';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useBiometricSupport } from '@/hooks/useBiometricSupport';
import { BiometricError, unlockWithBiometrics } from '@/lib/otpBiometric';
import { announceVaultRemoval, loadVault, removeVault, saveVault, type OtpVaultEntry } from '@/lib/otpStore';
import { ActionRow } from './ActionRow';
import { PreferenceRow } from './PreferenceRow';
import s from './page.module.scss';

/**
 * The Authenticator key this browser stores. A memory-only session has nothing
 * stored to manage, so the card exists only for a genuinely trusted device.
 */
export function AuthenticatorCard({ userId }: { userId: string }) {
  const router = useRouter();
  const [vault, setVault] = useState<OtpVaultEntry | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const [forgetting, setForgetting] = useState(false);
  const [togglingBiometric, setTogglingBiometric] = useState(false);
  const biometricSupported = useBiometricSupport();
  const biometricEnabled = !!vault?.biometric;

  useEffect(() => {
    let cancelled = false;
    void loadVault(userId)
      .catch(() => null)
      .then((stored) => {
        if (!cancelled) setVault(stored);
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  const forget = async () => {
    setForgetting(true);
    try {
      await removeVault(userId);
      announceVaultRemoval(userId);
      setVault(null);
      setConfirmForget(false);
      toast.success('This device no longer stores your Authenticator key.');
    } catch {
      toast.error('Could not forget the Authenticator on this device. Try again.');
    } finally {
      setForgetting(false);
    }
  };

  /**
   * Turning biometrics on needs the MEK, which only the Auth section can ask
   * for, so that half hands over to /auth. Turning it off needs only the key,
   * which one biometric check here recovers.
   */
  const setBiometricUnlock = async (enabled: boolean) => {
    if (enabled) {
      router.push('/auth?biometric=on');
      return;
    }
    if (!vault?.biometric) return;
    setTogglingBiometric(true);
    try {
      // First thing in the handler: iOS starts WebAuthn only from a tap.
      const key = await unlockWithBiometrics(vault.biometric, userId);
      const latest = (await loadVault(userId)) ?? vault;
      const { biometric: _removed, ...rest } = latest;
      const next: OtpVaultEntry = { ...rest, key };
      await saveVault(next);
      setVault(next);
      toast.success('Codes on this device now open without biometrics.');
    } catch (err) {
      if (err instanceof BiometricError && err.kind === 'cancelled') return;
      toast.error('Could not turn off biometric unlock. Try again.');
    } finally {
      setTogglingBiometric(false);
    }
  };

  return (
    <>
      {vault && (
        <Card data-testid="auth-device-section">
          <CardHeader>
            <CardTitle>Authenticator</CardTitle>
          </CardHeader>
          <CardContent className={s.securityBody}>
            <ActionRow
              label="Trusted on this device"
              description={
                <>
                  {biometricEnabled
                    ? 'This browser stores your Authenticator key, locked by a passkey, so codes work offline. '
                    : 'This browser stores your Authenticator key so codes work offline. '}
                  Forgetting it removes the local key and cache; your synced credentials stay in your account.
                </>
              }
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmForget(true)}
                data-testid="forget-auth-device-btn"
              >
                <ShieldOff size={14} />
                Forget this device
              </Button>
            </ActionRow>

            {(biometricSupported || biometricEnabled) && (
              <>
                <div className={s.divider} />
                <PreferenceRow
                  testId="pref-auth-biometric"
                  label="Require biometrics"
                  description="Ask for Face ID, Touch ID or fingerprint before showing codes on this device."
                  moreInfo={
                    'The key is then stored only locked by a passkey on this device, so someone holding your ' +
                    'unlocked phone still cannot open your codes. Codes lock again after 30 seconds in the ' +
                    'background or 2 minutes untouched. Works offline. Applies to this device only.'
                  }
                  checked={biometricEnabled}
                  disabled={togglingBiometric}
                  onChange={(checked) => void setBiometricUnlock(checked)}
                />
              </>
            )}
          </CardContent>
        </Card>
      )}

      <AlertDialog open={confirmForget} onOpenChange={setConfirmForget}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Forget Authenticator on this device?</AlertDialogTitle>
            <AlertDialogDescription>
              Offline codes will stop working in this browser. Your encrypted credentials remain synced, and you can
              trust this device again later with your passphrase.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={forgetting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={forgetting}
              onClick={(event) => {
                event.preventDefault();
                void forget();
              }}
            >
              {forgetting ? 'Forgetting…' : 'Forget device'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

import { useOtpVault } from '@/contexts/OtpVaultContext';
import s from './AuthPage.module.scss';

type AuthBannerProps = {
  authenticated: boolean;
  onTrust: () => void;
};

/** The one thing most worth knowing about the codes on screen, if anything is. */
export function AuthBanner({ authenticated, onTrust }: AuthBannerProps) {
  const vault = useOtpVault();

  if (!authenticated || vault.phase !== 'ready') return null;
  if (vault.syncState === 'signed-out') {
    return <p className={s.banner}>Sync is paused — sign in again to add or change credentials.</p>;
  }
  if (vault.syncState === 'offline' || vault.syncState === 'error') {
    return <p className={s.banner}>Offline. Codes keep working; changes need a connection.</p>;
  }
  if (vault.clockSuspect) {
    return (
      <p className={s.bannerWarn}>
        This device&rsquo;s clock is out by more than {Math.round(Math.abs(vault.serverTimeOffsetMs) / 1000)}s. Codes
        may be rejected until it is corrected.
      </p>
    );
  }
  if (!vault.trusted) {
    return (
      <p className={s.banner}>
        This device is not trusted — codes are available for this visit only.{' '}
        <button type="button" className={s.bannerAction} onClick={onTrust}>
          Trust this device
        </button>
      </p>
    );
  }
  return null;
}

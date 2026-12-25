import { Button } from '@/components/ui/button';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function IntroStep({ onAdvance }: Pick<WizardStepProps, 'onAdvance'>) {
  return (
    <section className={s.section} data-testid="rotation-intro">
      <h2 className={s.heading}>Replace your encryption keys</h2>
      <p className={s.body}>
        This replaces the encryption keys for your Secrets, Seals, Authenticator entries, their history and every
        encrypted attachment. Plaintext Notes are not affected. Keep your current and new passphrases available until it
        finishes.
      </p>
      <p className={s.warning}>
        If your connection drops or this device restarts, sign in again to resume — your existing data stays readable
        until the very last step. Unsaved encrypted drafts left on other devices will no longer open after this
        completes.
      </p>
      <p className={s.hint}>
        Use a laptop or desktop on power and a stable network, and keep this page open. Rotation cannot recover data
        that is already damaged or missing, and it cannot revoke anything that has already been copied off this account.
      </p>
      <Button onClick={onAdvance} data-testid="rotation-start">
        Get started
      </Button>
    </section>
  );
}

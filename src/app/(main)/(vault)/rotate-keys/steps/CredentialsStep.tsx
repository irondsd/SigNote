import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MIN_PASSPHRASE_LENGTH } from '@/config/constants';
import { passphraseProblem } from '@/lib/rotation/wizard';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

type Credentials = { current: string; next: string; confirmation: string };

export const EMPTY_CREDENTIALS: Credentials = { current: '', next: '', confirmation: '' };

type CredentialsStepProps = WizardStepProps & {
  credentials: Credentials;
  onCredentialsChange: (credentials: Credentials) => void;
};

export function CredentialsStep({ wizard, state, onAdvance, credentials, onCredentialsChange }: CredentialsStepProps) {
  const { current, next, confirmation } = credentials;
  const issue = next || confirmation ? passphraseProblem(next, confirmation) : null;

  const verify = async () => {
    await wizard.setCredentials(current, next, confirmation);
    if (wizard.canAdvance('credentials')) onAdvance();
  };

  return (
    <section className={s.section} data-testid="rotation-credentials">
      <h2 className={s.heading}>Verify and choose a passphrase</h2>
      <p className={s.body}>
        {state.resuming
          ? 'Enter your current passphrase and the new one you chose when this rotation started. Both are checked in this browser and never sent anywhere.'
          : 'Your current passphrase is checked in this browser and never sent anywhere. You may keep the same passphrase — a fresh salt means the stored halves change either way — but changing it is recommended.'}
      </p>
      <div className={s.field}>
        <label className={s.label} htmlFor="rotate-current">
          Current passphrase
        </label>
        <Input
          id="rotate-current"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(event) => onCredentialsChange({ ...credentials, current: event.target.value })}
          data-testid="rotation-current-passphrase"
        />
      </div>
      <div className={s.field}>
        <label className={s.label} htmlFor="rotate-new">
          New passphrase
        </label>
        <Input
          id="rotate-new"
          type="password"
          autoComplete="new-password"
          placeholder={`At least ${MIN_PASSPHRASE_LENGTH} characters`}
          value={next}
          onChange={(event) => onCredentialsChange({ ...credentials, next: event.target.value })}
          data-testid="rotation-new-passphrase"
        />
      </div>
      <div className={s.field}>
        <label className={s.label} htmlFor="rotate-confirm">
          Confirm new passphrase
        </label>
        <Input
          id="rotate-confirm"
          type="password"
          autoComplete="new-password"
          value={confirmation}
          onChange={(event) => onCredentialsChange({ ...credentials, confirmation: event.target.value })}
          data-testid="rotation-confirm-passphrase"
        />
      </div>
      {issue && <p className={s.error}>{issue}</p>}
      {state.reusingPassphrase && (
        <p className={s.hint}>You kept the same passphrase. Your keys are still being replaced.</p>
      )}
      <div className={s.actions}>
        <Button
          onClick={() => void verify()}
          disabled={state.busy || !current || !!issue}
          data-testid="rotation-verify-passphrase"
        >
          {state.busy ? 'Checking…' : 'Verify and continue'}
        </Button>
      </div>
    </section>
  );
}

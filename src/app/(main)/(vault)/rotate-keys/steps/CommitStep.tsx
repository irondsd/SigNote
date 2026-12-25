import { Button } from '@/components/ui/button';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function CommitStep({ wizard, state }: Omit<WizardStepProps, 'onAdvance'>) {
  return (
    <section className={s.section} data-testid="rotation-commit">
      <h2 className={s.heading}>Activate the new keys</h2>
      <p className={s.body}>
        Everything has been re-encrypted and verified. Activating switches your whole vault over in one step. After this
        your old passphrase and old recovery files stop working.
      </p>
      <div className={s.actions}>
        <Button variant="outline" onClick={() => void wizard.cancel()} disabled={state.busy}>
          Cancel
        </Button>
        <Button onClick={() => void wizard.commit()} disabled={state.busy} data-testid="rotation-activate">
          {state.busy ? 'Activating…' : 'Activate new keys'}
        </Button>
      </div>
    </section>
  );
}

import Link from 'next/link';

import { Button } from '@/components/ui/button';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function ConfirmStep({ wizard, state }: Omit<WizardStepProps, 'onAdvance'>) {
  return (
    <section className={s.section} data-testid="rotation-confirm">
      <h2 className={s.heading}>Ready to start</h2>
      <p className={s.body}>
        Starting freezes changes to your encrypted data and creates the new copies alongside the existing ones. Nothing
        is replaced until the final step, and you can cancel until then.
      </p>
      <p className={s.warning}>
        You confirmed that unsaved encrypted drafts on other devices will become unrecoverable, and other sessions have
        been revoked. Those two things are not undone by cancelling.
      </p>
      <div className={s.actions}>
        <Button variant="outline" asChild>
          <Link href="/secrets">Not now</Link>
        </Button>
        <Button onClick={() => void wizard.begin()} disabled={state.busy} data-testid="rotation-begin">
          {state.busy ? 'Starting…' : 'Start rotation'}
        </Button>
      </div>
    </section>
  );
}

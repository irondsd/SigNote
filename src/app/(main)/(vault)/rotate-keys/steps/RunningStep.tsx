import { Button } from '@/components/ui/button';
import { RotationProgressBar } from './RotationProgressBar';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function RunningStep({ wizard, state }: Omit<WizardStepProps, 'onAdvance'>) {
  return (
    <section className={s.section} data-testid="rotation-running">
      <h2 className={s.heading}>Replacing your encrypted data</h2>
      <p className={s.body}>Keep this page open. If it is interrupted you can sign in again and resume.</p>
      <RotationProgressBar state={state} />
      <div className={s.actions}>
        {/* Pausing stops the worker where it stands. Everything already
                  accepted by the server survives, so resuming picks up rather
                  than starting over — and cancelling is still lossless. */}
        {state.busy ? (
          <Button variant="outline" onClick={() => wizard.pauseProcessing()} data-testid="rotation-pause">
            Pause
          </Button>
        ) : (
          <Button variant="outline" onClick={() => void wizard.cancel()} data-testid="rotation-cancel">
            Cancel
          </Button>
        )}
        <Button onClick={() => void wizard.process()} disabled={state.busy} data-testid="rotation-process">
          {state.busy ? 'Working…' : state.progress ? 'Resume' : 'Begin re-encrypting'}
        </Button>
      </div>
    </section>
  );
}

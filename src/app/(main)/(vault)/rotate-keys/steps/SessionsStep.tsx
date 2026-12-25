import { Button } from '@/components/ui/button';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function SessionsStep({ wizard, state, onAdvance }: WizardStepProps) {
  return (
    <section className={s.section} data-testid="rotation-sessions">
      <h2 className={s.heading}>Sign out everywhere else</h2>
      {state.resuming && (
        <p className={s.warning} data-testid="rotation-resuming">
          A rotation is already in progress on this account. Nothing that was already done is lost — signing in again
          cleared the server&apos;s record of which session owns it, so this step has to be repeated before it can
          continue.
        </p>
      )}
      <p className={s.body}>
        Every other session must end before the keys can be replaced, so that no other device can write with the old
        keys while this runs. This is irreversible — those devices will need to sign in again even if you cancel the
        rotation.
      </p>
      <p className={s.hint}>
        It cannot erase anything already on those devices. If you have unsaved work elsewhere, save it first.
      </p>
      {state.sessions.checked && (
        <p className={s.hint} data-testid="rotation-session-count">
          {state.sessions.otherSessions === 0
            ? 'This is now the only active session.'
            : `${state.sessions.otherSessions} other session${state.sessions.otherSessions === 1 ? '' : 's'} still active.`}
        </p>
      )}
      <div className={s.actions}>
        <Button
          variant="outline"
          onClick={() => void wizard.revokeOtherSessions()}
          disabled={state.busy}
          data-testid="rotation-revoke-others"
        >
          Revoke all other sessions
        </Button>
        <Button onClick={onAdvance} disabled={!wizard.canAdvance() || state.busy} data-testid="rotation-next">
          Continue
        </Button>
      </div>
    </section>
  );
}

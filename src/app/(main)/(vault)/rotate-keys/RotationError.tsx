import { ShieldAlert } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { RotationWizard } from '@/hooks/useRotationWizard';
import type { WizardState } from '@/lib/rotation/wizard';
import s from './page.module.scss';

export function RotationError({ wizard, state }: { wizard: RotationWizard; state: WizardState }) {
  const { error } = state;
  if (!error) return null;

  return (
    <div role="alert">
      <p className={s.error} data-testid="rotation-error">
        <ShieldAlert size={14} aria-hidden /> {error}
      </p>
      {/* Cancelling needs the same single-session prerequisite as every
                other step, so a device signing in mid-rotation otherwise leaves
                the user fenced with no way out. Offer the two actions as one. */}
      {error.startsWith('Another session signed in.') && state.operation && (
        <div className={s.actions}>
          <Button
            variant="outline"
            onClick={() => void wizard.revokeAndCancel()}
            disabled={state.busy}
            data-testid="rotation-revoke-and-cancel"
          >
            Revoke other sessions and cancel
          </Button>
        </div>
      )}
    </div>
  );
}

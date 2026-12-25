import type { RotationWizard } from '@/hooks/useRotationWizard';
import type { WizardState } from '@/lib/rotation/wizard';

export type WizardStepProps = {
  wizard: RotationWizard;
  state: WizardState;
  /** Moves on to the next step on the rail. */
  onAdvance: () => void;
};

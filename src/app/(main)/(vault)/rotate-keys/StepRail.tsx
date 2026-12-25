import { CheckCircle } from 'lucide-react';

import type { WizardStep } from '@/lib/rotation/wizard';
import s from './page.module.scss';

const RAIL: { step: WizardStep; label: string }[] = [
  { step: 'intro', label: 'Overview' },
  { step: 'support', label: 'Support' },
  { step: 'sessions', label: 'Sessions' },
  { step: 'drafts', label: 'Local work' },
  { step: 'credentials', label: 'Passphrase' },
  { step: 'confirm', label: 'Start' },
  { step: 'running', label: 'Re-encrypt' },
  { step: 'recovery', label: 'Recovery file' },
  { step: 'commit', label: 'Activate' },
];

const order = (step: WizardStep) => RAIL.findIndex((entry) => entry.step === step);

export const stepAfter = (step: WizardStep): WizardStep => RAIL[Math.min(order(step) + 1, RAIL.length - 1)].step;

/**
 * The completed markers are status indicators, not checkboxes: they report what
 * the server has durably accepted, and a user cannot tick one.
 */
export function StepRail({ step }: { step: WizardStep }) {
  return (
    <ol className={s.rail} aria-label="Rotation steps">
      {RAIL.map((entry) => {
        const position = order(entry.step);
        const done = step === 'done' || position < order(step);
        return (
          <li
            key={entry.step}
            className={`${s.railItem} ${entry.step === step ? s.railCurrent : ''} ${done ? s.railDone : ''}`}
            aria-current={entry.step === step ? 'step' : undefined}
            data-state={done ? 'complete' : entry.step === step ? 'current' : 'pending'}
          >
            {done && <CheckCircle size={12} aria-hidden />}
            {entry.label}
          </li>
        );
      })}
    </ol>
  );
}

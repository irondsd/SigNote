'use client';

/**
 * The key-rotation wizard.
 *
 * Every rule it enforces lives in `lib/rotation/wizard.ts`; this page is the
 * rendering of that object. A disabled button here is a picture of
 * `canAdvance()`, never a second opinion about it — which matters because a
 * wizard that could be skipped by manipulating the DOM would be the kind of
 * safety story the plan explicitly refuses to accept.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { CheckCircle, KeyRound, Loader2 } from 'lucide-react';

import { useRotationWizard } from '@/hooks/useRotationWizard';
import { observeDraftFreeze } from '@/lib/rotation/drafts';
import type { WizardStep } from '@/lib/rotation/wizard';
import { RotationError } from './RotationError';
import { StepRail, stepAfter } from './StepRail';
import { CommitStep } from './steps/CommitStep';
import { ConfirmStep } from './steps/ConfirmStep';
import { CredentialsStep, EMPTY_CREDENTIALS } from './steps/CredentialsStep';
import { DoneStep } from './steps/DoneStep';
import { DraftsStep } from './steps/DraftsStep';
import { IntroStep } from './steps/IntroStep';
import { RecoveryStep } from './steps/RecoveryStep';
import { RunningStep } from './steps/RunningStep';
import { SessionsStep } from './steps/SessionsStep';
import { SupportStep } from './steps/SupportStep';
import s from './page.module.scss';

export default function RotateKeysPage() {
  const { status } = useSession();
  const router = useRouter();
  const { wizard, state } = useRotationWizard();
  // Held here rather than in its step, so what was typed survives leaving it.
  const [credentials, setCredentials] = useState(EMPTY_CREDENTIALS);

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/');
  }, [status, router]);

  // This tab is also an ordinary tab: if another one starts a rotation, it must
  // stop writing encrypted checkpoints too.
  useEffect(() => observeDraftFreeze(), []);

  useEffect(() => {
    if (wizard) void wizard.load();
  }, [wizard]);

  if (status !== 'authenticated' || !wizard || !state) return null;

  const { step } = state;
  const onAdvance = () => wizard.goTo(stepAfter(step));

  const steps: Record<WizardStep, ReactNode> = {
    intro: <IntroStep onAdvance={onAdvance} />,
    support: <SupportStep onAdvance={onAdvance} />,
    sessions: <SessionsStep wizard={wizard} state={state} onAdvance={onAdvance} />,
    drafts: <DraftsStep wizard={wizard} state={state} onAdvance={onAdvance} />,
    credentials: (
      <CredentialsStep
        wizard={wizard}
        state={state}
        onAdvance={onAdvance}
        credentials={credentials}
        onCredentialsChange={setCredentials}
      />
    ),
    confirm: <ConfirmStep wizard={wizard} state={state} />,
    running: <RunningStep wizard={wizard} state={state} />,
    recovery: <RecoveryStep wizard={wizard} state={state} />,
    commit: <CommitStep wizard={wizard} state={state} />,
    done: <DoneStep />,
  };

  return (
    <div className={s.container}>
      <div className={s.card} data-testid="rotation-wizard" data-step={step}>
        <div className={step === 'done' ? s.successIcon : s.iconWrap}>
          {step === 'done' ? <CheckCircle size={40} strokeWidth={1.3} /> : <KeyRound size={40} strokeWidth={1.3} />}
        </div>
        <StepRail step={step} />
        {steps[step]}
        <RotationError wizard={wizard} state={state} />
        {state.busy && (
          <p className={s.hint} role="status">
            <Loader2 size={14} aria-hidden className="animate-spin" /> Working…
          </p>
        )}
      </div>
    </div>
  );
}

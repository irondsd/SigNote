import { useRef } from 'react';
import { Download, Upload } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function RecoveryStep({ wizard, state }: Omit<WizardStepProps, 'onAdvance'>) {
  const recoveryInput = useRef<HTMLInputElement | null>(null);

  const saveRecoveryFile = () => {
    const file = wizard.buildRecoveryFile();
    const url = URL.createObjectURL(new Blob([file.contents], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = file.filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const readRecoveryFile = async (file: File | undefined) => {
    if (!file) return;
    await wizard.confirmRecoveryFile(await file.text());
  };

  return (
    <section className={s.section} data-testid="rotation-recovery">
      <h2 className={s.heading}>Save your new recovery file</h2>
      <p className={s.body}>
        This file is the only way back into the new keys if you forget the new passphrase. Save it somewhere safe, then
        select it again so this device can confirm it really works.
      </p>
      <p className={s.hint}>
        Until the rotation is activated this file is marked as pending: it does not unlock your current data, and it is
        useless if you cancel.
      </p>
      <div className={s.actions}>
        <Button variant="outline" onClick={saveRecoveryFile} data-testid="rotation-save-recovery">
          <Download size={16} aria-hidden /> Save recovery file
        </Button>
        <Button
          onClick={() => recoveryInput.current?.click()}
          disabled={state.busy || !state.recoverySaved}
          data-testid="rotation-verify-recovery"
        >
          <Upload size={16} aria-hidden /> Confirm the saved file
        </Button>
      </div>
      <input
        ref={recoveryInput}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(event) => void readRecoveryFile(event.target.files?.[0])}
        data-testid="rotation-recovery-input"
      />
    </section>
  );
}

import { Button } from '@/components/ui/button';
import { discardDraftKeys } from '@/lib/rotation/drafts';
import type { WizardStepProps } from './types';
import s from '../page.module.scss';

export function DraftsStep({ wizard, state, onAdvance }: WizardStepProps) {
  const drafts = state.drafts?.scan.drafts ?? [];
  const unreadableKeys = state.drafts?.scan.unreadableKeys ?? [];

  const discard = (keys: string[]) => {
    discardDraftKeys(keys);
    wizard.rescanDrafts();
  };

  return (
    <section className={s.section} data-testid="rotation-drafts">
      <h2 className={s.heading}>Resolve unsaved work</h2>
      <p className={s.body}>
        Unsaved drafts on this device are stored with the keys that are about to be replaced. Save them from their
        editors, or discard them here.
      </p>

      {state.drafts?.scan.storageUnavailable && (
        <p className={s.error} data-testid="rotation-draft-storage-error">
          This browser will not let the app read its local storage, so it cannot tell whether you have unsaved drafts.
          Allow site data for this site and scan again.
        </p>
      )}

      {drafts.length > 0 && (
        <ul className={s.list} data-testid="rotation-draft-list">
          {drafts.map((draft) => (
            <li key={draft.draftId ?? draft.title} className={s.listRow}>
              <span className={s.listTitle}>{draft.title || 'Untitled'}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => discard([draft.draftId ? `sn_draft:${draft.draftId}` : 'sn_draft'])}
              >
                Discard
              </Button>
            </li>
          ))}
        </ul>
      )}

      {unreadableKeys.length > 0 && (
        <>
          <p className={s.error} data-testid="rotation-draft-unreadable">
            {unreadableKeys.length === 1
              ? '1 saved item could not be read.'
              : `${unreadableKeys.length} saved items could not be read.`}{' '}
            They may be drafts whose storage was damaged, so this cannot be treated as “no unsaved work”. Nothing is
            deleted unless you choose to.
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => discard(unreadableKeys)}
            data-testid="rotation-discard-unreadable"
          >
            Discard unreadable items
          </Button>
        </>
      )}

      <label className={s.acknowledgement}>
        <input
          type="checkbox"
          checked={state.acknowledgedOtherDevices}
          onChange={(event) => wizard.acknowledgeOtherDevices(event.target.checked)}
          data-testid="rotation-ack-other-devices"
        />
        <span>
          I checked my other devices. I understand that remaining unsaved encrypted drafts will become unrecoverable
          after rotation.
        </span>
      </label>

      <div className={s.actions}>
        <Button variant="outline" onClick={() => wizard.rescanDrafts()} data-testid="rotation-rescan-drafts">
          Scan again
        </Button>
        <Button onClick={onAdvance} disabled={!wizard.canAdvance() || state.busy} data-testid="rotation-next">
          Continue
        </Button>
      </div>
    </section>
  );
}

import { Lock } from 'lucide-react';
import { TooltipOrPopover } from '@/components/TooltipOrPopover/TooltipOrPopover';
import { Button } from '@/components/ui/button';
import { DecryptTimer } from './DecryptTimer';
import type { RevealTime } from './useRevealCountdown';
import s from './SealNoteModal.module.scss';

type RevealControlsProps = {
  remaining: RevealTime;
  onAddMinute: () => void;
  onEncrypt: () => void;
};

/** The countdown on a readable Seal, and the button that ends it early. */
export function RevealControls({ remaining: { seconds, outOf }, onAddMinute, onEncrypt }: RevealControlsProps) {
  return (
    <>
      <TooltipOrPopover
        trigger={
          <div className={s.timerWrapper}>
            <DecryptTimer timeLeft={seconds} total={outOf} onClick={onAddMinute} />
          </div>
        }
        side="bottom"
      >
        {Math.floor(seconds / 60)}:{(seconds % 60).toString().padStart(2, '0')} remaining — click to add a minute
      </TooltipOrPopover>
      <TooltipOrPopover
        trigger={
          <Button
            variant="ghost"
            size="icon-sm"
            className="p-2 w-8 h-8"
            type="button"
            onClick={onEncrypt}
            data-testid="encrypt-btn"
            title="Encrypt"
            aria-label="Re-encrypt now"
          >
            <Lock size={16} />
          </Button>
        }
        side="bottom"
      >
        Re-encrypt now
      </TooltipOrPopover>
    </>
  );
}

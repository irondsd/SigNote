import { Info } from 'lucide-react';

import { TooltipOrPopover } from '@/components/TooltipOrPopover/TooltipOrPopover';
import { Switch } from '@/components/ui/switch';
import { ActionRow } from './ActionRow';
import s from './page.module.scss';

type PreferenceRowProps = {
  label: string;
  description: string;
  moreInfo: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  testId: string;
};

/**
 * One security switch: what it does, and — behind the info icon — what it costs.
 * These are trades rather than features, so the row that offers one has to be
 * able to state the downside without the description becoming a paragraph.
 */
export function PreferenceRow({
  label,
  description,
  moreInfo,
  checked,
  disabled,
  onChange,
  testId,
}: PreferenceRowProps) {
  return (
    <ActionRow
      labelClassName={s.prefLabel}
      label={
        <>
          {label}
          <TooltipOrPopover
            trigger={
              <button
                type="button"
                className={s.infoTrigger}
                aria-label={`About: ${label}`}
                data-testid={`${testId}-info`}
              >
                <Info size={14} />
              </button>
            }
            side="top"
          >
            <span className={s.infoTooltip}>{moreInfo}</span>
          </TooltipOrPopover>
        </>
      }
      description={description}
    >
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-label={label}
        data-testid={testId}
      />
    </ActionRow>
  );
}

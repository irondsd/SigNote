import type { ReactNode } from 'react';

import { TooltipOrPopover } from '@/components/TooltipOrPopover/TooltipOrPopover';
import s from './page.module.scss';

/** One line of a settings card: what it does on the left, the control on the right. */
export function ActionRow({
  label,
  labelClassName = '',
  description,
  children,
}: {
  label: ReactNode;
  labelClassName?: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={s.actionRow}>
      <div className={s.actionInfo}>
        <span className={`${s.actionLabel} ${labelClassName}`}>{label}</span>
        <span className={s.actionDesc}>{description}</span>
      </div>
      {children}
    </div>
  );
}

/** Explains a disabled control, which gets no pointer events of its own. */
export function Unavailable({ reason, children }: { reason: string | null; children: ReactNode }) {
  if (!reason) return children;
  return (
    <TooltipOrPopover
      trigger={
        <span tabIndex={0} className={s.tooltipWrapper}>
          {children}
        </span>
      }
      side="left"
    >
      {reason}
    </TooltipOrPopover>
  );
}

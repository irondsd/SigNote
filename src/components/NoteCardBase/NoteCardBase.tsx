'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { AlarmClock, Archive, Flame, Pin } from 'lucide-react';
import { formatSnoozeDate, isSnoozeDue, isSnoozed } from '@/lib/snooze';
import { cn } from '@/utils/cn';
import { RelativeDate } from '@/components/RelativeDate/RelativeDate';
import { Tag, type TagLike } from '@/components/Tag/Tag';
import type { PendingMark } from '@/lib/tiers';
import { PendingFlag } from './PendingFlag';
import s from './NoteCardBase.module.scss';

const MAX_CARD_TAGS = 3;

type NoteCardBaseProps = {
  title?: string;
  updatedAt: string | Date;
  color?: string | null;
  pattern?: string | null;
  onClick: (rect: DOMRect) => void;
  showArchivedBadge?: boolean;
  archived?: boolean;
  /** With `archived`, decides the snooze marker: see `lib/snooze.ts`. */
  snoozedUntil?: string | Date | null;
  content?: React.ReactNode;
  pinned?: boolean;
  hasExpiry?: boolean;
  /** Changes of it that the server does not have yet. */
  pending?: PendingMark;
  tags?: TagLike[];
  'data-testid'?: string;
};

export function NoteCardBase({
  title,
  updatedAt,
  color,
  pattern,
  onClick,
  showArchivedBadge = false,
  archived = false,
  snoozedUntil = null,
  content,
  pinned = false,
  hasExpiry = false,
  pending,
  tags,
  'data-testid': testId,
}: NoteCardBaseProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  // Back from a snooze and not opened yet: still `archived` in storage, but it
  // lists — and must read — as an active note.
  const snoozeDue = isSnoozeDue({ archived, snoozedUntil });
  const snoozed = isSnoozed({ archived, snoozedUntil });

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    setIsOverflowing(el.scrollHeight > el.clientHeight);
  }, [content]);

  return (
    <div
      data-testid={testId}
      className={cn(s.card)}
      data-color={color || undefined}
      data-pattern={pattern || undefined}
      role="button"
      tabIndex={0}
      onClick={(e) => onClick((e.currentTarget as HTMLElement).getBoundingClientRect())}
      onKeyDown={(e) =>
        (e.key === 'Enter' || e.key === ' ') && onClick((e.currentTarget as HTMLElement).getBoundingClientRect())
      }
    >
      {(pinned || hasExpiry || pending || snoozeDue) && (
        <div className={s.indicators}>
          {pending && <PendingFlag pending={pending} />}
          {snoozeDue && (
            <span
              className={s.snoozeIndicator}
              data-testid="snooze-flag"
              aria-label="Back from snooze"
              title="Back from snooze"
            >
              <AlarmClock size={12} />
            </span>
          )}
          {pinned && (
            <span className={s.pinIndicator} data-testid="pin-flag" aria-label="Pinned">
              <Pin size={12} />
            </span>
          )}
          {hasExpiry && (
            <span className={s.expiryIndicator} data-testid="expiry-flag" aria-label="Self-destructs">
              <Flame size={12} />
            </span>
          )}
        </div>
      )}
      {title && <h3 className={s.title}>{title}</h3>}
      {content != null && (
        <div ref={contentRef} className={cn(s.content, isOverflowing && s.contentFaded)}>
          {content}
        </div>
      )}
      <div className={s.footer}>
        {showArchivedBadge && archived && !snoozeDue && !snoozed && (
          <span data-testid="archived-badge" className={s.archivedBadge}>
            <Archive size={11} strokeWidth={1.9} />
            Archived
          </span>
        )}
        {snoozed && (
          <span data-testid="snoozed-badge" className={s.archivedBadge}>
            <AlarmClock size={11} strokeWidth={1.9} />
            Until {formatSnoozeDate(snoozedUntil!)}
          </span>
        )}
        {tags && tags.length > 0 && (
          <div className={s.tags} data-testid="card-tags">
            {tags.slice(0, MAX_CARD_TAGS).map((t) => (
              <Tag key={t.name} tag={t} size="xs" variant="soft" />
            ))}
            {tags.length > MAX_CARD_TAGS && <span className={s.tagsMore}>+{tags.length - MAX_CARD_TAGS}</span>}
          </div>
        )}
        <RelativeDate updatedAt={updatedAt} className={s.date} />
      </div>
    </div>
  );
}

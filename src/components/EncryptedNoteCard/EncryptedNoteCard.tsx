'use client';

import { EncryptedPlaceholder } from '@/components/EncryptedPlaceholder/EncryptedPlaceholder';
import { NoteCardBase } from '@/components/NoteCardBase/NoteCardBase';
import { useTags } from '@/hooks/useTags';
import { sanitizeNoteHtml } from '@/lib/sanitizeNoteHtml';
import type { CachedSealNote, CachedSecretNote } from '@/lib/tiers';

export type EncryptedNoteCardProps = {
  note: CachedSecretNote | CachedSealNote;
  onClick: (rect: DOMRect) => void;
  /** An unlocked Secret's body. Without it the card shows a placeholder; Seals never have one. */
  decryptedContent?: string;
  showArchivedBadge?: boolean;
  showTags?: boolean;
  /** The note is still being created. */
  saving?: boolean;
};

export function EncryptedNoteCard({
  note,
  onClick,
  decryptedContent,
  showArchivedBadge = false,
  showTags = true,
  saving = false,
}: EncryptedNoteCardProps) {
  // The page already refreshes tags. Cards can reuse a fresh result.
  const { resolve } = useTags({ refetchOnMount: true });

  return (
    <NoteCardBase
      data-testid="secret-card"
      title={note.title}
      updatedAt={note.updatedAt}
      color={note.color}
      pattern={note.pattern}
      onClick={onClick}
      showArchivedBadge={showArchivedBadge}
      archived={note.archived}
      snoozedUntil={note.snoozedUntil}
      pinned={note.pinned}
      hasExpiry={Boolean(note.expiresAt || note.burnAfterReading)}
      pending={saving ? 'sending' : undefined}
      tags={resolve(showTags ? note.tags : undefined)}
      content={
        note.burnAfterReading || !decryptedContent ? (
          <EncryptedPlaceholder rows={4} ciphertext={note.encryptedBody?.ciphertext} />
        ) : (
          <div dangerouslySetInnerHTML={{ __html: sanitizeNoteHtml(decryptedContent) }} />
        )
      }
    />
  );
}

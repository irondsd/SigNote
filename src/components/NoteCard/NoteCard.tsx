'use client';

import DOMPurify from 'dompurify';
import type { CachedNote } from '@/hooks/useNoteMutations';
import { NoteCardBase } from '@/components/NoteCardBase/NoteCardBase';
import { EncryptedPlaceholder } from '@/components/EncryptedPlaceholder/EncryptedPlaceholder';
import { useTags } from '@/hooks/useTags';

const PURIFY_CONFIG = {
  ADD_TAGS: ['div'],
  ADD_ATTR: ['data-type', 'data-file-id', 'data-filename', 'data-size', 'data-mime-type'],
};

type NoteCardProps = {
  note: CachedNote;
  onClick: (rect: DOMRect) => void;
  showArchivedBadge?: boolean;
};

export function NoteCard({ note, onClick, showArchivedBadge = false }: NoteCardProps) {
  const hidePreview = note.burnAfterReading;
  // The page already refreshes tags. Cards can reuse a fresh result.
  const { resolve } = useTags({ refetchOnMount: true });
  return (
    <NoteCardBase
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
      saving={note._id.startsWith('temp-')}
      tags={resolve(note.tags)}
      data-testid="note-card"
      content={
        hidePreview ? (
          <EncryptedPlaceholder rows={4} />
        ) : note.content ? (
          <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(note.content, PURIFY_CONFIG) }} />
        ) : undefined
      }
    />
  );
}

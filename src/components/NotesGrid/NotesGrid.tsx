'use client';

import { useState } from 'react';
import { BaseGrid, type TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { NoteCard } from '@/components/NoteCard/NoteCard';
import { SortableNoteCard } from '@/components/NoteCard/SortableNoteCard';
import { NoteModal } from '@/components/NoteModal/LazyNoteModals';
import { useInitialNoteId } from '@/hooks/useInitialNoteId';
import { getStableKey } from '@/lib/stableKeyStore';
import type { CachedNote } from '@/lib/tiers';
import { setNoteIdParam, clearNoteIdParam } from '@/utils/noteIdUrl';

export function NotesGrid(props: TierGridProps<CachedNote>) {
  const [selected, setSelected] = useState<CachedNote | null>(null);
  const [cardRect, setCardRect] = useState<DOMRect | null>(null);

  useInitialNoteId(props.notes, setSelected);

  return (
    <BaseGrid
      {...props}
      tier="notes"
      onNoteClick={(note, rect) => {
        setNoteIdParam(note._id);
        setSelected(note);
        setCardRect(rect);
      }}
      renderCard={(note, onClick, showArchivedBadge, isDragDisabled) => (
        <SortableNoteCard
          key={getStableKey(note._id)}
          note={note}
          onClick={onClick}
          showArchivedBadge={showArchivedBadge}
          isDragDisabled={isDragDisabled}
        />
      )}
      renderOverlayCard={(note, showArchivedBadge) => (
        <NoteCard note={note} onClick={() => {}} showArchivedBadge={showArchivedBadge} />
      )}
    >
      {selected && (
        <NoteModal
          note={selected}
          cardRect={cardRect ?? undefined}
          onClose={() => {
            clearNoteIdParam();
            setSelected(null);
            setCardRect(null);
          }}
        />
      )}
    </BaseGrid>
  );
}

'use client';

import { useCallback, useState } from 'react';
import { BaseGrid, type TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { NoteCard } from '@/components/NoteCard/NoteCard';
import { SortableNoteCard } from '@/components/NoteCard/SortableNoteCard';
import { NoteModal } from '@/components/NoteModal/LazyNoteModals';
import { useInitialNoteId } from '@/hooks/useInitialNoteId';
import type { CachedNote } from '@/lib/tiers';
import { setNoteIdParam, clearNoteIdParam } from '@/utils/noteIdUrl';

type Selected = { note: CachedNote; cardRect?: DOMRect; history?: boolean };

export function NotesGrid(props: TierGridProps<CachedNote>) {
  const [selected, setSelected] = useState<Selected | null>(null);

  const open = useCallback(
    (note: CachedNote, options?: { history?: boolean }) => setSelected({ note, history: options?.history }),
    [],
  );
  useInitialNoteId(props.notes, open, { tier: 'notes' });

  return (
    <BaseGrid
      {...props}
      tier="notes"
      onNoteClick={(note, cardRect) => {
        setNoteIdParam(note._id);
        setSelected({ note, cardRect });
      }}
      renderCard={(note, onClick, showArchivedBadge, isDragDisabled) => (
        <SortableNoteCard
          key={note._id}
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
          key={selected.note._id}
          note={selected.note}
          cardRect={selected.cardRect}
          startInHistory={selected.history}
          onClose={() => {
            clearNoteIdParam();
            setSelected(null);
          }}
        />
      )}
    </BaseGrid>
  );
}

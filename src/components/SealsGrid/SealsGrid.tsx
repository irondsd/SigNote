'use client';

import { useCallback, useState } from 'react';
import { BaseGrid, type TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { EncryptedNoteCard } from '@/components/EncryptedNoteCard/EncryptedNoteCard';
import { SortableEncryptedCard } from '@/components/EncryptedNoteCard/SortableEncryptedCard';
import { SealNoteModal } from '@/components/SealNoteModal/SealNoteModal';
import { useInitialNoteId } from '@/hooks/useInitialNoteId';
import type { CachedSealNote } from '@/lib/tiers';
import { setNoteIdParam, clearNoteIdParam } from '@/utils/noteIdUrl';

export function SealsGrid(props: TierGridProps<CachedSealNote>) {
  const [selected, setSelected] = useState<{ note: CachedSealNote; history?: boolean } | null>(null);

  const open = useCallback(
    (note: CachedSealNote, options?: { history?: boolean }) => setSelected({ note, history: options?.history }),
    [],
  );
  useInitialNoteId(props.notes, open, { tier: 'seals' });

  return (
    <BaseGrid
      {...props}
      tier="seals"
      onNoteClick={(note) => {
        setNoteIdParam(note._id);
        open(note);
      }}
      renderCard={(note, onClick, showArchivedBadge, isDragDisabled) => (
        <SortableEncryptedCard
          key={note._id}
          note={note}
          onClick={onClick}
          showArchivedBadge={showArchivedBadge}
          isDragDisabled={isDragDisabled}
        />
      )}
      renderOverlayCard={(note, showArchivedBadge) => (
        <EncryptedNoteCard note={note} onClick={() => {}} showArchivedBadge={showArchivedBadge} />
      )}
    >
      {selected && (
        <SealNoteModal
          note={selected.note}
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

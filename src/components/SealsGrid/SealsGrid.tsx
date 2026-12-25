'use client';

import { useState } from 'react';
import { BaseGrid, type TierGridProps } from '@/components/BaseGrid/BaseGrid';
import { EncryptedNoteCard } from '@/components/EncryptedNoteCard/EncryptedNoteCard';
import { SortableEncryptedCard } from '@/components/EncryptedNoteCard/SortableEncryptedCard';
import { SealNoteModal } from '@/components/SealNoteModal/SealNoteModal';
import { useInitialNoteId } from '@/hooks/useInitialNoteId';
import { getStableKey } from '@/lib/stableKeyStore';
import type { CachedSealNote } from '@/lib/tiers';
import { setNoteIdParam, clearNoteIdParam } from '@/utils/noteIdUrl';

export function SealsGrid(props: TierGridProps<CachedSealNote>) {
  const [selected, setSelected] = useState<CachedSealNote | null>(null);

  useInitialNoteId(props.notes, setSelected);

  return (
    <BaseGrid
      {...props}
      tier="seals"
      onNoteClick={(note) => {
        setNoteIdParam(note._id);
        setSelected(note);
      }}
      renderCard={(note, onClick, showArchivedBadge, isDragDisabled) => (
        <SortableEncryptedCard
          key={getStableKey(note._id)}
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
          note={selected}
          onClose={() => {
            clearNoteIdParam();
            setSelected(null);
          }}
        />
      )}
    </BaseGrid>
  );
}

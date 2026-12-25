'use client';

import { useState } from 'react';
import { EncryptedNoteCard } from '@/components/EncryptedNoteCard/EncryptedNoteCard';
import { SealNoteModal } from '@/components/SealNoteModal/SealNoteModal';
import type { CachedSealNote } from '@/lib/tiers';
import { StripShell, type TierStripProps } from './StripShell';

export function SealsStrip({ onItemClick, ...strip }: TierStripProps<CachedSealNote>) {
  const [selected, setSelected] = useState<CachedSealNote | null>(null);

  return (
    <>
      <StripShell {...strip} tier="seals">
        {strip.notes.slice(0, strip.cap).map((note) => (
          <EncryptedNoteCard
            key={note._id}
            note={note}
            showArchivedBadge={note.archived}
            showTags={false}
            onClick={() => {
              onItemClick?.();
              setSelected(note);
            }}
          />
        ))}
      </StripShell>
      {selected && <SealNoteModal note={selected} onClose={() => setSelected(null)} />}
    </>
  );
}

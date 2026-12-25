'use client';

import { useState } from 'react';
import { NoteCard } from '@/components/NoteCard/NoteCard';
import { NoteModal } from '@/components/NoteModal/NoteModal';
import type { CachedNote } from '@/lib/tiers';
import { StripShell, type TierStripProps } from './StripShell';

export function NotesStrip({ onItemClick, ...strip }: TierStripProps<CachedNote>) {
  const [selected, setSelected] = useState<CachedNote | null>(null);
  const [cardRect, setCardRect] = useState<DOMRect | null>(null);

  return (
    <>
      <StripShell {...strip} tier="notes">
        {strip.notes.slice(0, strip.cap).map((note) => (
          <NoteCard
            key={note._id}
            note={note}
            showArchivedBadge={note.archived}
            onClick={(rect) => {
              onItemClick?.();
              setSelected(note);
              setCardRect(rect);
            }}
          />
        ))}
      </StripShell>
      {selected && <NoteModal note={selected} cardRect={cardRect ?? undefined} onClose={() => setSelected(null)} />}
    </>
  );
}

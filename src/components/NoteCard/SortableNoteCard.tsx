'use client';

import { SortableWrapper } from '@/components/SortableWrapper/SortableWrapper';
import { NoteCard, type NoteCardProps } from './NoteCard';

type SortableNoteCardProps = NoteCardProps & { isDragDisabled: boolean };

export function SortableNoteCard({ isDragDisabled, ...card }: SortableNoteCardProps) {
  return (
    <SortableWrapper id={card.note._id} isDragDisabled={isDragDisabled}>
      <NoteCard {...card} />
    </SortableWrapper>
  );
}

'use client';

import { SortableWrapper } from '@/components/SortableWrapper/SortableWrapper';
import { EncryptedNoteCard, type EncryptedNoteCardProps } from './EncryptedNoteCard';

type SortableEncryptedCardProps = EncryptedNoteCardProps & { isDragDisabled: boolean };

export function SortableEncryptedCard({ isDragDisabled, ...card }: SortableEncryptedCardProps) {
  return (
    <SortableWrapper id={card.note._id} isDragDisabled={isDragDisabled}>
      <EncryptedNoteCard {...card} />
    </SortableWrapper>
  );
}

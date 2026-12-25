'use client';

import { SortableWrapper } from '@/components/SortableWrapper/SortableWrapper';
import { isTempId } from '@/lib/tempId';
import { EncryptedNoteCard, type EncryptedNoteCardProps } from './EncryptedNoteCard';

type SortableEncryptedCardProps = Omit<EncryptedNoteCardProps, 'saving'> & { isDragDisabled: boolean };

export function SortableEncryptedCard({ isDragDisabled, ...card }: SortableEncryptedCardProps) {
  const id = card.note._id;
  return (
    <SortableWrapper id={id} isDragDisabled={isDragDisabled}>
      <EncryptedNoteCard {...card} saving={isTempId(id)} />
    </SortableWrapper>
  );
}

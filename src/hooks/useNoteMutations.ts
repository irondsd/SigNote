'use client';

import { trpcClient } from '@/lib/trpcClient';
import type { CachedNote } from '@/lib/tiers';
import { asStyles, dispatchCommonUpdate } from './internal/tierClient';
import {
  commonTempNote,
  useCreateTier,
  useDeleteTier,
  useUndeleteTier,
  useUpdateTier,
  type CreateInput,
} from './internal/useTierMutations';

type NoteContent = Pick<CachedNote, 'content'>;
type CreateNoteInput = CreateInput & NoteContent;

export const useCreateNote = (callbacks?: { onError?: (vars: CreateNoteInput) => void }) =>
  useCreateTier<CachedNote, CreateNoteInput>(
    'notes',
    (input) => trpcClient.notes.create.mutate({ ...input, ...asStyles(input) }),
    (input, tempId) => ({ ...commonTempNote(input, tempId), content: input.content }),
    callbacks,
  );

export const useDeleteNote = () => useDeleteTier<CachedNote>('notes', (id) => trpcClient.notes.delete.mutate({ id }));

export const useUndeleteNote = () =>
  useUndeleteTier<CachedNote>('notes', ({ id }) => trpcClient.notes.restore.mutate({ id }));

export const useUpdateNote = () =>
  useUpdateTier<CachedNote, NoteContent>(
    'notes',
    ({ id, ...data }) =>
      dispatchCommonUpdate('notes', id, data) ??
      trpcClient.notes.update.mutate({ id, title: data.title, content: data.content }),
    'content',
  );

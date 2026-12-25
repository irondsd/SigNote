'use client';

import { trpcClient } from '@/lib/trpcClient';
import type { CachedSealNote } from '@/lib/tiers';
import type { EncryptedPayload } from '@/types/crypto';
import { asStyles, dispatchCommonUpdate } from './internal/tierClient';
import {
  commonTempNote,
  useCreateTier,
  useDeleteTier,
  useUndeleteTier,
  useUpdateTier,
  type CreateInput,
} from './internal/useTierMutations';

type SealContent = Pick<CachedSealNote, 'encryptedBody' | 'wrappedNoteKey'>;

type CreateSealInput = CreateInput & {
  /** Minted in the browser, so the Seal is created in one write. */
  id?: string;
  fileIds?: string[];
  encryptBody: (
    sealId: string,
  ) => Promise<{ encryptedBody: EncryptedPayload; wrappedNoteKey: EncryptedPayload } | null>;
};

/**
 * With an `id` the body is encrypted against it first and the Seal is created
 * in one write — body, key and attachment links together, which a Seal whose
 * attachments are under its own key requires. Without one, the server assigns
 * the id, the body is encrypted against that, and a second write stores it.
 */
async function createSeal({ encryptBody, ...input }: CreateSealInput): Promise<CachedSealNote> {
  const seal = { ...input, ...asStyles(input) };
  if (input.id) {
    const encrypted = await encryptBody(input.id);
    return trpcClient.seals.create.mutate({ ...seal, ...encrypted });
  }

  const created = await trpcClient.seals.create.mutate(seal);
  const encrypted = await encryptBody(created._id);
  if (!encrypted) return created;
  const updated = await trpcClient.seals.update.mutate({ id: created._id, ...encrypted, fileIds: input.fileIds });
  return updated ?? created;
}

export const useCreateSeal = (callbacks?: { onError?: () => void }) =>
  useCreateTier<CachedSealNote, CreateSealInput>(
    'seals',
    createSeal,
    (input, tempId) => ({ ...commonTempNote(input, tempId), encryptedBody: null, wrappedNoteKey: null }),
    callbacks,
  );

export const useDeleteSeal = () =>
  useDeleteTier<CachedSealNote>('seals', (id) => trpcClient.seals.delete.mutate({ id }));

export const useUndeleteSeal = () =>
  useUndeleteTier<CachedSealNote>('seals', ({ id }) => trpcClient.seals.restore.mutate({ id }));

export const useUpdateSeal = () =>
  useUpdateTier<CachedSealNote, SealContent>(
    'seals',
    ({ id, ...data }) =>
      dispatchCommonUpdate('seals', id, data) ??
      trpcClient.seals.update.mutate({
        id,
        title: data.title,
        encryptedBody: data.encryptedBody,
        wrappedNoteKey: data.wrappedNoteKey,
        fileIds: data.fileIds,
      }),
    'encryptedBody',
  );

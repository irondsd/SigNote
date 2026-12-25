'use client';

import { trpcClient } from '@/lib/trpcClient';
import type { CachedSecretNote } from '@/lib/tiers';
import { asStyles, dispatchCommonUpdate } from './internal/tierClient';
import {
  commonTempNote,
  useCreateTier,
  useDeleteTier,
  useUndeleteTier,
  useUpdateTier,
  type CreateInput,
} from './internal/useTierMutations';

type SecretContent = Pick<CachedSecretNote, 'encryptedBody'>;
type CreateSecretInput = CreateInput & SecretContent & { fileIds?: string[] };

export const useCreateSecret = (callbacks?: { onError?: () => void }) =>
  useCreateTier<CachedSecretNote, CreateSecretInput>(
    'secrets',
    (input) => trpcClient.secrets.create.mutate({ ...input, ...asStyles(input) }),
    (input, tempId) => ({ ...commonTempNote(input, tempId), encryptedBody: input.encryptedBody }),
    callbacks,
  );

export const useDeleteSecret = () =>
  useDeleteTier<CachedSecretNote>('secrets', (id) => trpcClient.secrets.delete.mutate({ id }));

export const useUndeleteSecret = () =>
  useUndeleteTier<CachedSecretNote>('secrets', ({ id }) => trpcClient.secrets.restore.mutate({ id }));

export const useUpdateSecret = () =>
  useUpdateTier<CachedSecretNote, SecretContent>(
    'secrets',
    ({ id, ...data }) =>
      dispatchCommonUpdate('secrets', id, data) ??
      trpcClient.secrets.update.mutate({
        id,
        title: data.title,
        encryptedBody: data.encryptedBody,
        fileIds: data.fileIds,
      }),
    'encryptedBody',
  );

import { z } from 'zod';

import { protectedProcedure, router } from '@/server/trpc';
import { vaultExportStartEnabled } from '@/server/vaultExport/enablement';
import { beginVaultExport } from '@/server/vaultExport/begin';
import { VaultExportError } from '@/server/vaultExport/errors';
import { cancelVaultExport, finishVaultExport } from '@/server/vaultExport/operation';
import { getVaultExportAvailability, getVaultExportSummary } from '@/server/vaultExport/summary';
import { mapError, withMappedErrors } from './_errors';

const operationSchema = z.object({ operationId: z.uuid() }).strict();
const selectionSchema = z
  .object({
    notes: z.boolean(),
    secrets: z.boolean(),
    seals: z.boolean(),
    authenticators: z.boolean(),
  })
  .strict();

const execute = withMappedErrors(
  'VAULT_EXPORT_FAILED',
  mapError(
    VaultExportError,
    { NOT_FOUND: 'NOT_FOUND', INVALID_SELECTION: 'BAD_REQUEST', LIMIT: 'PAYLOAD_TOO_LARGE', DISABLED: 'FORBIDDEN' },
    'CONFLICT',
  ),
);

export const vaultExportRouter = router({
  availability: protectedProcedure.query(({ ctx }) =>
    execute(() => getVaultExportAvailability(ctx.userId, vaultExportStartEnabled())),
  ),
  summary: protectedProcedure.query(({ ctx }) =>
    execute(() => getVaultExportSummary(ctx.userId, vaultExportStartEnabled())),
  ),
  begin: protectedProcedure.input(selectionSchema).mutation(({ ctx, input }) =>
    execute(() => {
      if (!vaultExportStartEnabled()) throw new VaultExportError('DISABLED');
      return beginVaultExport(ctx.userId, input);
    }),
  ),
  finish: protectedProcedure
    .input(operationSchema.extend({ manifestDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict())
    .mutation(({ ctx, input }) =>
      execute(() => finishVaultExport(ctx.userId, input.operationId, input.manifestDigest)),
    ),
  cancel: protectedProcedure
    .input(operationSchema)
    .mutation(({ ctx, input }) => execute(() => cancelVaultExport(ctx.userId, input.operationId))),
});

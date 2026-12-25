import { z } from 'zod';

import { vaultImportAnalysisSchema, vaultImportPlanSchema } from '@/lib/vaultBackup/importSchemas';
import { protectedProcedure, router } from '@/server/trpc';
import { VaultImportError } from '@/server/vaultImport/errors';
import { getVaultImportService } from '@/server/vaultImport/instance';
import { mapError, withMappedErrors } from './_errors';

const operation = z.object({ operationId: z.uuid() }).strict();

const run = withMappedErrors(
  'VAULT_IMPORT_FAILED',
  mapError(
    VaultImportError,
    { NOT_FOUND: 'NOT_FOUND', EXPIRED: 'TIMEOUT', INVALID_ARCHIVE: 'BAD_REQUEST', LIMIT: 'PAYLOAD_TOO_LARGE' },
    'CONFLICT',
  ),
);

export const vaultImportRouter = router({
  analyze: protectedProcedure
    .input(vaultImportAnalysisSchema)
    .mutation(({ ctx, input }) => run(() => getVaultImportService().analyze(ctx, input))),
  begin: protectedProcedure
    .input(operation.extend({ plan: vaultImportPlanSchema }).strict())
    .mutation(({ ctx, input }) => run(() => getVaultImportService().begin(ctx, input.operationId, input.plan))),
  status: protectedProcedure
    .input(operation)
    .query(({ ctx, input }) => run(() => getVaultImportService().status(ctx, input.operationId))),
  commit: protectedProcedure
    .input(operation)
    .mutation(({ ctx, input }) => run(() => getVaultImportService().commit(ctx, input.operationId))),
  discardUnfinished: protectedProcedure.mutation(({ ctx }) =>
    run(() => getVaultImportService().discardUnfinished(ctx)),
  ),
  cancel: protectedProcedure
    .input(operation)
    .mutation(({ ctx, input }) => run(() => getVaultImportService().cancel(ctx, input.operationId))),
});

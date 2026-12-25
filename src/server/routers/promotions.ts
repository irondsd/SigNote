import { TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { z } from 'zod';

import { releaseFiles } from '@/controllers/files';
import {
  prepareNotePromotion,
  prepareSecretPromotion,
  promoteNoteToSecret,
  promoteSecretToSeal,
  PromotionError,
  type PromotionErrorCode,
} from '@/controllers/promotions';
import { MAX_VERSIONS } from '@/config/constants';
import { encryptedPayload, fileIdList, objectId } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';

const version = z.object({
  id: objectId,
  encryptedBody: encryptedPayload.nullable(),
  fileIds: fileIdList.optional(),
});
const fileReplacements = z.array(z.object({ sourceId: objectId, encryptedId: objectId })).max(100);

const ERRORS: Record<PromotionErrorCode, { code: TRPC_ERROR_CODE_KEY; message: string }> = {
  NOT_FOUND: { code: 'NOT_FOUND', message: 'Item not found' },
  CONFLICT: { code: 'CONFLICT', message: 'The item changed while it was being moved' },
  BURN_ARMED: { code: 'BAD_REQUEST', message: 'Cancel burn after reading before moving this item' },
  INVALID_FILES: { code: 'BAD_REQUEST', message: 'Attachments changed while the item was being moved' },
};

async function run<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof PromotionError)) throw error;
    throw new TRPCError({ ...ERRORS[error.code], cause: error });
  }
}

const promotion = z.object({
  id: objectId,
  expectedUpdatedAt: z.string().datetime(),
  encryptedBody: encryptedPayload.nullable(),
  fileIds: fileIdList.optional(),
  versions: z.array(version).max(MAX_VERSIONS),
  fileReplacements,
});

export const promotionsRouter = router({
  /** `files.release`, under the name that already installed clients call. */
  cleanupUploads: protectedProcedure
    .input(z.object({ ids: z.array(objectId).max(100) }))
    .mutation(({ ctx, input }) => releaseFiles(ctx.userId, input.ids)),

  prepareNote: protectedProcedure
    .input(z.object({ id: objectId }))
    .query(({ ctx, input }) => run(() => prepareNotePromotion(ctx.userId, input.id))),

  prepareSecret: protectedProcedure
    .input(z.object({ id: objectId }))
    .query(({ ctx, input }) => run(() => prepareSecretPromotion(ctx.userId, input.id))),

  noteToSecret: protectedProcedure
    .input(promotion)
    .mutation(({ ctx, input }) => run(() => promoteNoteToSecret(ctx.userId, input))),

  secretToSeal: protectedProcedure
    .input(promotion.extend({ wrappedNoteKey: encryptedPayload.nullable() }))
    .mutation(({ ctx, input }) => run(() => promoteSecretToSeal(ctx.userId, input))),
});

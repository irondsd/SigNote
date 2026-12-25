import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { MAX_TITLE } from '@/config/constants';
import { isDuplicateKeyError } from '@/controllers/tags';
import { sealTier } from '@/db/tiers';
import { encryptedPayload, fileIdList, noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts, reportFilesProcedure } from './_tier';

const { procedures, onOwned, createNote, updateContent } = makeTierRouterParts(sealTier);

export const sealsRouter = router({
  ...procedures,

  reportFiles: reportFilesProcedure(sealTier),

  create: protectedProcedure
    .input(
      z.object({
        // Minted in the browser so attachments can be encrypted against the
        // Seal before it exists. Omitted, the server assigns one.
        id: z.uuidv7().optional(),
        title: z.string().max(MAX_TITLE).default(''),
        // Both optional for the two-step create flow.
        encryptedBody: encryptedPayload.nullish(),
        wrappedNoteKey: encryptedPayload.nullish(),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        fileIds: fileIdList.optional(),
        tags: tagIdList.optional(),
      }),
    )
    .mutation(async ({ ctx, input: { encryptedBody = null, wrappedNoteKey = null, ...seal } }) => {
      try {
        return await createNote(ctx.userId, { ...seal, encryptedBody, wrappedNoteKey });
      } catch (error) {
        if (seal.id && isDuplicateKeyError(error)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Seal id already exists' });
        }
        throw error;
      }
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        encryptedBody: encryptedPayload.nullish(),
        wrappedNoteKey: encryptedPayload.nullish(),
        fileIds: fileIdList.optional(),
      }),
    )
    .mutation(onOwned((userId, { id, ...patch }) => updateContent(userId, id, patch))),
});

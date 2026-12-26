import { z } from 'zod';

import { MAX_TITLE } from '@/config/constants';
import { sealTier } from '@/db/tiers';
import {
  contentOp,
  encryptedPayload,
  fileIdList,
  newId,
  noteColor,
  notePattern,
  objectId,
  op,
  tagIdList,
} from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts, reportFilesProcedure } from './_tier';

const { procedures, createNote, updateContent } = makeTierRouterParts(sealTier);

export const sealsRouter = router({
  ...procedures,

  reportFiles: reportFilesProcedure(sealTier),

  create: protectedProcedure
    .input(
      z.object({
        // Minted in the browser so attachments can be encrypted against the
        // Seal before it exists. Omitted, the server assigns one.
        id: newId.optional(),
        title: z.string().max(MAX_TITLE).default(''),
        // Both optional for the two-step create flow.
        encryptedBody: encryptedPayload.nullish(),
        wrappedNoteKey: encryptedPayload.nullish(),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        fileIds: fileIdList.optional(),
        tags: tagIdList.optional(),
        op: op.optional(),
      }),
    )
    .mutation(({ ctx, input: { encryptedBody = null, wrappedNoteKey = null, ...seal } }) =>
      createNote(ctx.userId, { ...seal, encryptedBody, wrappedNoteKey }),
    ),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        encryptedBody: encryptedPayload.nullish(),
        wrappedNoteKey: encryptedPayload.nullish(),
        fileIds: fileIdList.optional(),
        op: contentOp.optional(),
      }),
    )
    .mutation(updateContent),
});

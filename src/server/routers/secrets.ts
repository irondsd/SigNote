import { z } from 'zod';

import { MAX_TITLE } from '@/config/constants';
import { secretTier } from '@/db/tiers';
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

const { procedures, createNote, updateContent } = makeTierRouterParts(secretTier);

export const secretsRouter = router({
  ...procedures,

  reportFiles: reportFilesProcedure(secretTier),

  create: protectedProcedure
    .input(
      z.object({
        id: newId.optional(),
        title: z.string().max(MAX_TITLE).default(''),
        encryptedBody: encryptedPayload.nullish(),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        fileIds: fileIdList.optional(),
        tags: tagIdList.optional(),
        op: op.optional(),
      }),
    )
    .mutation(({ ctx, input: { encryptedBody = null, ...secret } }) =>
      createNote(ctx.userId, { ...secret, encryptedBody }),
    ),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        encryptedBody: encryptedPayload.nullish(),
        fileIds: fileIdList.optional(),
        op: contentOp.optional(),
      }),
    )
    .mutation(updateContent),
});

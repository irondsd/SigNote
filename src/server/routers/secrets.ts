import { z } from 'zod';

import { MAX_TITLE } from '@/config/constants';
import { secretTier } from '@/db/tiers';
import { encryptedPayload, fileIdList, noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts, reportFilesProcedure } from './_tier';

const { procedures, onOwned, createNote, updateContent } = makeTierRouterParts(secretTier);

export const secretsRouter = router({
  ...procedures,

  reportFiles: reportFilesProcedure(secretTier),

  create: protectedProcedure
    .input(
      z.object({
        title: z.string().max(MAX_TITLE).default(''),
        encryptedBody: encryptedPayload.nullish(),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        fileIds: fileIdList.optional(),
        tags: tagIdList.optional(),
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
      }),
    )
    .mutation(onOwned((userId, { id, ...patch }) => updateContent(userId, id, patch))),
});

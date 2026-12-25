import { z } from 'zod';

import { MAX_TITLE } from '@/config/constants';
import { secretTier } from '@/db/tiers';
import { encryptedPayload, noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts } from './_tier';

const { procedures, onOwned, linkFiles, createNote } = makeTierRouterParts({
  repo: secretTier,
  noteTier: 'secret',
  filesInRestored: (_note, reported) => reported,
});

export const secretsRouter = router({
  ...procedures,

  create: protectedProcedure
    .input(
      z.object({
        title: z.string().max(MAX_TITLE).default(''),
        encryptedBody: encryptedPayload.nullish(),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        fileIds: z.array(objectId).default([]),
        tags: tagIdList.optional(),
      }),
    )
    .mutation(({ ctx, input: { fileIds, encryptedBody = null, ...secret } }) =>
      createNote(ctx.userId, { ...secret, encryptedBody }, fileIds),
    ),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        encryptedBody: encryptedPayload.nullish(),
        fileIds: z.array(objectId).default([]),
      }),
    )
    .mutation(
      onOwned(async (userId, { id, title, encryptedBody, fileIds }) => {
        const updated = await secretTier.update(userId, id, { title, encryptedBody });
        await linkFiles(userId, id, fileIds);
        return updated;
      }),
    ),
});

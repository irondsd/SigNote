import { z } from 'zod';

import { MAX_CONTENT, MAX_TITLE } from '@/config/constants';
import { noteTier } from '@/db/tiers';
import { contentOp, newId, noteColor, notePattern, objectId, op, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts } from './_tier';

const { procedures, createNote, updateContent } = makeTierRouterParts(noteTier);

export const notesRouter = router({
  ...procedures,

  create: protectedProcedure
    .input(
      z.object({
        id: newId.optional(),
        title: z.string().max(MAX_TITLE).default(''),
        content: z.string().max(MAX_CONTENT).default(''),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        tags: tagIdList.optional(),
        op: op.optional(),
      }),
    )
    .mutation(({ ctx, input }) => createNote(ctx.userId, input)),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        content: z.string().max(MAX_CONTENT).optional(),
        op: contentOp.optional(),
      }),
    )
    .mutation(updateContent),
});

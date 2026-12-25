import { z } from 'zod';

import { MAX_CONTENT, MAX_TITLE } from '@/config/constants';
import { noteTier } from '@/db/tiers';
import { noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts } from './_tier';

const { procedures, onOwned, createNote, updateContent } = makeTierRouterParts(noteTier);

export const notesRouter = router({
  ...procedures,

  create: protectedProcedure
    .input(
      z.object({
        title: z.string().max(MAX_TITLE).default(''),
        content: z.string().max(MAX_CONTENT).default(''),
        color: noteColor.optional(),
        pattern: notePattern.optional(),
        tags: tagIdList.optional(),
      }),
    )
    .mutation(({ ctx, input }) => createNote(ctx.userId, input)),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        content: z.string().max(MAX_CONTENT).optional(),
      }),
    )
    .mutation(onOwned((userId, { id, title, content }) => updateContent(userId, id, { title, content }))),
});

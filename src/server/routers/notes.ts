import { z } from 'zod';

import { MAX_CONTENT, MAX_TITLE } from '@/config/constants';
import { noteTier } from '@/db/tiers';
import { extractFileIds } from '@/lib/fileIds';
import { noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { makeTierRouterParts } from './_tier';

// Content is plaintext here, so the files a note refers to are read out of it.
const { procedures, onOwned, linkFiles, createNote } = makeTierRouterParts({
  repo: noteTier,
  noteTier: 'note',
  filesInRestored: (note) => extractFileIds(note.content),
});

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
    .mutation(({ ctx, input }) => createNote(ctx.userId, input, extractFileIds(input.content))),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        title: z.string().max(MAX_TITLE).optional(),
        content: z.string().max(MAX_CONTENT).optional(),
      }),
    )
    .mutation(
      onOwned(async (userId, { id, title, content }) => {
        const updated = await noteTier.update(userId, id, { title, content });
        await linkFiles(userId, id, extractFileIds(content ?? ''));
        return updated;
      }),
    ),
});

import { z } from 'zod';

import { releaseFiles } from '@/controllers/files';
import { objectId } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';

/** Uploads and downloads are route handlers (`app/api/files`): they carry bytes. */
export const filesRouter = router({
  /**
   * The browser has no more use for these uploads: their draft was discarded, or
   * the operation they were for failed. Files a note mentions are left alone, so
   * this is safe to call without knowing whether a save went through.
   */
  release: protectedProcedure.input(z.object({ ids: z.array(objectId).max(500) })).mutation(async ({ ctx, input }) => {
    await releaseFiles(ctx.userId, input.ids);
    return { success: true as const };
  }),
});

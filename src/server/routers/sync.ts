import { z } from 'zod';

import { pullChanges } from '@/controllers/sync';
import { protectedProcedure, router } from '@/server/trpc';

export const syncRouter = router({
  /**
   * What changed since `cursor`, the one from the page before. `null` asks for
   * everything, and so does one the server can no longer continue from.
   */
  pull: protectedProcedure
    .input(z.object({ cursor: z.string().max(200).nullable() }))
    .query(({ ctx, input }) => pullChanges(ctx.userId, input.cursor)),
});

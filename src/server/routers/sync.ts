import { z } from 'zod';

import { pullChanges } from '@/controllers/sync';
import { assertAccount, forAccount } from '@/server/ownership';
import { protectedProcedure, router } from '@/server/trpc';

export const syncRouter = router({
  /**
   * What changed since `cursor`, the one from the page before. `null` asks for
   * everything, and so does one the server can no longer continue from.
   */
  pull: protectedProcedure
    .input(z.object({ cursor: z.string().max(200).nullable(), ...forAccount }))
    .query(({ ctx, input }) => {
      assertAccount(ctx.userId, input.account);
      return pullChanges(ctx.userId, input.cursor);
    }),
});

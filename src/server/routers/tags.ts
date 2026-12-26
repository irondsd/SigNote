import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { TAG_COLORS, type TagColor } from '@/config/noteStyles';
import {
  createTag,
  deleteTag,
  getTagById,
  isDuplicateKeyError,
  listTagsWithCounts,
  tagNameTaken,
  updateTag,
} from '@/controllers/tags';
import { normalizeTagName } from '@/lib/tagName';
import { assertOwner } from '@/server/ownership';
import { objectId, op } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';

const tagColor = z.enum(TAG_COLORS);

/**
 * With an `op`, a change may have waited on a device and may arrive twice. That
 * needs no receipt, as it does for notes: creating returns the tag that is there,
 * deleting leaves nothing either way, and of two changes the later one stays.
 */
const fromDevice = op.optional();

function assertAccount(userId: string, made?: { account?: string }) {
  if (made?.account && made.account !== userId) throw new TRPCError({ code: 'FORBIDDEN', message: 'ACCOUNT_MISMATCH' });
}

export const tagsRouter = router({
  list: protectedProcedure.query(({ ctx }) => listTagsWithCounts(ctx.userId)),

  create: protectedProcedure
    .input(z.object({ id: z.uuidv7().optional(), name: z.string(), color: tagColor.nullish(), op: fromDevice }))
    .mutation(async ({ ctx, input }) => {
      assertAccount(ctx.userId, input.op);
      if (!normalizeTagName(input.name)) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Tag name is required' });
      }
      return createTag(ctx.userId, input.name, input.color, input.id, input.op?.editedAt);
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: objectId,
        name: z.string().optional(),
        color: tagColor.optional(),
        /** The tag's `updatedAt` as the device knew it. */
        base: z.coerce.date().optional(),
        op: fromDevice,
      }),
    )
    // Null only with an `op`: the tag has been deleted.
    .mutation(async ({ ctx, input }) => {
      assertAccount(ctx.userId, input.op);
      const tag = await getTagById(input.id);
      if (!tag && input.op) return null;
      assertOwner(tag, ctx.userId);

      const patch: { name?: string; color?: TagColor } = {};

      if (input.name !== undefined) {
        const normalized = normalizeTagName(input.name);
        if (!normalized) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Tag name is required' });
        if (await tagNameTaken(ctx.userId, normalized, input.id)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'A tag with that name already exists' });
        }
        patch.name = normalized;
      }

      if (input.color !== undefined) {
        patch.color = input.color as TagColor;
      }

      if (Object.keys(patch).length === 0) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Nothing to update' });
      }

      try {
        return await updateTag(
          ctx.userId,
          input.id,
          patch,
          input.op && { editedAt: input.op.editedAt, base: input.base },
        );
      } catch (err) {
        // A concurrent rename can win the uniqueness race after the tagNameTaken check.
        if (isDuplicateKeyError(err)) {
          throw new TRPCError({ code: 'CONFLICT', message: 'A tag with that name already exists' });
        }
        throw err;
      }
    }),

  delete: protectedProcedure.input(z.object({ id: objectId, op: fromDevice })).mutation(async ({ ctx, input }) => {
    assertAccount(ctx.userId, input.op);
    const tag = await getTagById(input.id);
    if (!tag && input.op) return { success: true as const };
    assertOwner(tag, ctx.userId);
    await deleteTag(ctx.userId, input.id);
    return { success: true as const };
  }),
});

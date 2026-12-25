import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { linkFilesToNote, restoreFilesByNoteId, softDeleteFilesByNoteId } from '@/controllers/files';
import { getOwnedTagIds, touchTags } from '@/controllers/tags';
import { withVaultWrite } from '@/db/encryptionState';
import type { NoteTier } from '@/db/schema';
import type { NewTierNote, TierNote, TierRepo } from '@/db/tier';
import { assertOwner } from '@/server/ownership';
import { listParams, noteColor, notePattern, objectId, tagIdList } from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { metaInput, resolveMetaUpdate } from './_meta';

type TierRouterOptions<C extends object, V extends Partial<C>> = {
  repo: TierRepo<C, V>;
  /** The name attachments file this tier's notes under. */
  noteTier: NoteTier;
  /**
   * The files a restored version refers to. Plaintext content can be read here;
   * for ciphertext the client decrypts the version and reports the ids.
   */
  filesInRestored: (note: TierNote<C>, reported: string[]) => string[];
};

/**
 * Everything the three note tiers' routers have in common: listing, the
 * single-purpose mutations, version history, and the shared halves of `create`
 * and `update` (whose input schemas are the tier's own).
 */
export function makeTierRouterParts<C extends object, V extends Partial<C>>({
  repo,
  noteTier,
  filesInRestored,
}: TierRouterOptions<C, V>) {
  /**
   * Resolver for a mutation of one existing note: holds the account's write
   * lock throughout and rejects ids that are missing (404) or foreign (403).
   * `mutate` also gets the note as it was before the mutation.
   *
   * Deliberately a wrapper and not tRPC middleware — `next()` reports a failure
   * as a value, which would commit the transaction instead of rolling it back.
   */
  const onOwned =
    <I extends { id: string }, R>(mutate: (userId: string, input: I, note: TierNote<C>) => Promise<R>) =>
    ({ ctx: { userId }, input }: { ctx: { userId: string }; input: I }): Promise<R> =>
      withVaultWrite(userId, async () => {
        const note = assertOwner(await repo.getById(userId, input.id), userId);
        return mutate(userId, input, note);
      });

  const linkFiles = async (userId: string, id: string, fileIds: string[]) => {
    if (fileIds.length > 0) await linkFilesToNote(userId, id, noteTier, fileIds);
  };

  const createNote = (userId: string, { tags, ...note }: NewTierNote<C>, fileIds: string[]): Promise<TierNote<C>> =>
    withVaultWrite(userId, async () => {
      const ownedTags = tags ? await getOwnedTagIds(userId, tags) : [];
      const created = await repo.create(userId, { ...note, tags: ownedTags } as NewTierNote<C>);
      if (ownedTags.length > 0) await touchTags(userId, ownedTags);
      await linkFiles(userId, created._id, fileIds);
      return created;
    });

  const procedures = {
    list: protectedProcedure
      .input(listParams)
      .query(({ ctx, input: { tags, ...options } }) => repo.list(ctx.userId, { ...options, tagIds: tags })),

    // Soft-delete (trash), attachments included. Repeating it changes nothing:
    // moving the note's `deletedAt` past its files' would lose them on restore.
    delete: protectedProcedure.input(z.object({ id: objectId })).mutation(
      onOwned(async (userId, { id }, note) => {
        if (!note.deletedAt) {
          const deletedAt = new Date();
          await repo.softDelete(userId, id, deletedAt);
          await softDeleteFilesByNoteId(id, userId, deletedAt);
        }
        return { success: true as const };
      }),
    ),

    // Restore from trash, with the attachments that were deleted along with it.
    restore: protectedProcedure.input(z.object({ id: objectId })).mutation(
      onOwned(async (userId, { id }, note) => {
        const restored = await repo.restore(userId, id);
        if (note.deletedAt) await restoreFilesByNoteId(id, userId, note.deletedAt);
        return restored;
      }),
    ),

    setArchived: protectedProcedure
      .input(z.object({ id: objectId, archived: z.boolean() }))
      .mutation(onOwned((userId, { id, archived }) => repo.setArchived(userId, id, archived))),

    // Snooze: archive the note until a date, after which it lists as active
    // again on its own (see `snoozedUntil` in schema.ts). `null` ends a snooze —
    // sent when a returned note is first opened, or to wake one early.
    setSnooze: protectedProcedure
      // `z.null()` first, for the reason given on `expiresAt` in `_meta.ts`.
      .input(z.object({ id: objectId, until: z.union([z.null(), z.coerce.date()]) }))
      .mutation(({ ctx, input }) => {
        if (input.until && input.until.getTime() <= Date.now()) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Snooze date must be in the future' });
        }
        return onOwned((userId, { id, until }: typeof input) =>
          until ? repo.snooze(userId, id, until) : repo.wake(userId, id),
        )({ ctx, input });
      }),

    setColor: protectedProcedure
      .input(z.object({ id: objectId, color: noteColor }))
      .mutation(onOwned((userId, { id, color }) => repo.setColor(userId, id, color))),

    setPattern: protectedProcedure
      .input(z.object({ id: objectId, pattern: notePattern }))
      .mutation(onOwned((userId, { id, pattern }) => repo.setPattern(userId, id, pattern))),

    setPosition: protectedProcedure
      .input(z.object({ id: objectId, position: z.number().finite() }))
      .mutation(onOwned((userId, { id, position }) => repo.setPosition(userId, id, position))),

    setTags: protectedProcedure.input(z.object({ id: objectId, tags: tagIdList })).mutation(
      onOwned(async (userId, { id, tags }) => {
        // Drop ids the user doesn't own (foreign / deleted) before persisting.
        const ownedTags = await getOwnedTagIds(userId, tags);
        const updated = await repo.setTags(userId, id, ownedTags);
        await touchTags(userId, ownedTags);
        return updated;
      }),
    ),

    // Pin / expiry / burn in one call; see `resolveMetaUpdate` for how they interact.
    setMeta: protectedProcedure
      .input(metaInput)
      .mutation(onOwned((userId, input) => repo.setMeta(userId, input.id, resolveMetaUpdate(input)))),

    versions: router({
      // Full history (oldest → newest) — the only endpoint that ships it.
      list: protectedProcedure.input(z.object({ id: objectId })).query(async ({ ctx, input }) => {
        const history = assertOwner(await repo.getVersions(ctx.userId, input.id), ctx.userId);
        return history.versions;
      }),

      // Idempotent single-version delete.
      delete: protectedProcedure.input(z.object({ id: objectId, versionId: objectId })).mutation(
        onOwned(async (userId, { id, versionId }) => {
          const updated = await repo.deleteVersion(userId, id, versionId);
          if (!updated) throw new TRPCError({ code: 'NOT_FOUND', message: 'Not found' });
          return { success: true as const };
        }),
      ),

      restore: protectedProcedure
        .input(z.object({ id: objectId, versionId: objectId, fileIds: z.array(objectId).optional() }))
        .mutation(
          onOwned(async (userId, { id, versionId, fileIds = [] }) => {
            const restored = await repo.restoreVersion(userId, id, versionId);
            if (!restored) throw new TRPCError({ code: 'NOT_FOUND', message: 'Version not found' });
            await linkFiles(userId, id, filesInRestored(restored, fileIds));
            return restored;
          }),
        ),
    }),
  };

  return { procedures, onOwned, linkFiles, createNote };
}

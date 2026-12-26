import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { reconcileFiles } from '@/controllers/fileMentions';
import { MAX_VERSIONS } from '@/config/constants';
import { FILES_MISSING } from '@/config/fileConstants';
import { areFilesStored } from '@/controllers/files';
import { fateOf, findReceipt, saveReceipt, type Receipt } from '@/controllers/sync';
import { getOwnedTagIds, touchTags } from '@/controllers/tags';
import { getEncryptionState, withVaultWrite } from '@/db/encryptionState';
import type { Edited, NewTierNote, TierNote, TierRepo } from '@/db/tier';
import { assertAccount, assertOwner } from '@/server/ownership';
import {
  contentOp,
  fileIdList,
  listParams,
  noteColor,
  notePattern,
  objectId,
  op,
  tagIdList,
} from '@/server/schemas/common';
import { protectedProcedure, router } from '@/server/trpc';
import { metaInput, resolveMetaUpdate } from './_meta';

type Op = z.infer<typeof op>;
type ContentOp = z.infer<typeof contentOp>;

/**
 * The answer to a mutation that came with an `op`.
 *
 *  - `applied`: as asked.
 *  - `won` / `lost`: the text had been changed elsewhere in the meantime. After
 *    `won` the note holds the edit sent, after `lost` the other text; the one
 *    that did not make it is in the history, as `versionId`. A deletion can only
 *    lose: the note was edited, and stays.
 *  - `gone`: there is no such note, for `reason`. Nothing was changed.
 *
 * `note` is the note as it is now, which after a repeat may be later than what
 * the operation left behind; null if there is none.
 *
 * `rev` tells a device whether it has heard of something later since: the note's,
 * or without one the account's latest. Missing from a repeated `gone`, which does
 * not say what is there now.
 */
export type OpAnswer<C> = Pick<Receipt, 'outcome' | 'reason' | 'versionId'> & {
  note: TierNote<C> | null;
  rev?: number;
};

/** What a mutation did. Without an `outcome` it was applied. */
type Done<C> = { note: TierNote<C> | null } & Partial<Pick<Edited<C>, 'outcome' | 'versionId'>>;

/**
 * Everything the three note tiers' routers have in common: listing, the
 * single-purpose mutations, version history, and the shared halves of `create`
 * and `update` (whose input schemas are the tier's own).
 *
 * Whatever can change which attachments a note mentions, or whether the note
 * counts, ends in `reconcileFiles`.
 */
export function makeTierRouterParts<C extends object, V extends Partial<C>>(repo: TierRepo<C, V>) {
  const { tier } = repo;
  type Note = TierNote<C>;

  /** Applies an operation, or repeats the answer if it already was. The caller holds the write lock. */
  const once = async (
    userId: string,
    { id: opId, account, files = [] }: Op,
    action: string,
    work: () => Promise<OpAnswer<C> & { noteId: string }>,
  ): Promise<OpAnswer<C>> => {
    assertAccount(userId, account);
    const revOf = async (note: Note | null) => note?.rev ?? (await getEncryptionState(userId)).changeSeq;
    const name = `${tier}.${action}`;
    const receipt = await findReceipt(userId, opId);
    if (receipt) {
      if (receipt.action !== name) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Operation id already used' });
      const { outcome, reason, versionId, noteId } = receipt;
      if (outcome === 'gone') return { outcome, reason, versionId, note: null };
      const note = await repo.getById(userId, noteId);
      return { outcome, reason, versionId, note, rev: await revOf(note) };
    }
    if (!(await areFilesStored(userId, files))) throw new TRPCError({ code: 'BAD_REQUEST', message: FILES_MISSING });
    const { noteId, note, outcome, reason = null, versionId = null } = await work();
    await saveReceipt(userId, { opId, action: name, noteId, outcome, reason, versionId });
    return { outcome, reason, versionId, note, rev: await revOf(note) };
  };

  /**
   * Resolver for a mutation of one existing note: holds the account's write
   * lock throughout. `mutate` gets the note as it was before the mutation.
   *
   * Without an `op`, a missing note is a 404 and the answer is `reply`, by
   * default the changed note. With one the answer is an `OpAnswer`, whatever the
   * type says: the types are those of the calls the app makes today.
   *
   * Deliberately a wrapper and not tRPC middleware — `next()` reports a failure
   * as a value, which would commit the transaction instead of rolling it back.
   */
  const onOwned =
    <I extends { id: string; op?: Op }, R = Note | null>(
      action: string,
      mutate: (userId: string, input: I, note: Note) => Promise<Done<C>>,
      reply: (done: Done<C>) => R = ({ note }) => note as R,
    ) =>
    ({ ctx: { userId }, input }: { ctx: { userId: string }; input: I }): Promise<R> =>
      withVaultWrite(userId, async () => {
        const { id } = input;
        if (!input.op) return reply(await mutate(userId, input, assertOwner(await repo.getById(userId, id), userId)));

        const answer = await once(userId, input.op, action, async () => {
          const note = await repo.getById(userId, id);
          // A note whose time is up takes no more changes, except the one that
          // cancels the timer; `getById` allows an hour for that.
          const cancelsTimer = 'expiresAt' in input && input.expiresAt === null;
          if (!note || (note.expiresAt && note.expiresAt <= new Date() && !cancelsTimer)) {
            const fate = await fateOf(userId, tier, id);
            return { noteId: id, outcome: 'gone', reason: fate === 'present' ? 'unknown' : fate, note: null };
          }
          return { noteId: id, outcome: 'applied', ...(await mutate(userId, input, note)) };
        });
        return answer as R;
      });

  /**
   * `note.id` is made by the browser, or left out by older ones. A device whose
   * edit finds its note deleted creates it again under the same id: the edit
   * wins, and what the id is bound into, such as a Seal's key, stays valid. Not
   * so if the note destroyed itself, or went up a tier and is still there.
   */
  const createNote = (userId: string, { op, tags, ...note }: NewTierNote<C> & { op?: Op }): Promise<Note> =>
    withVaultWrite(userId, async () => {
      const taken = () => new TRPCError({ code: 'CONFLICT', message: `This ${tier} id already exists` });
      const create = async () => {
        const ownedTags = tags ? await getOwnedTagIds(userId, tags) : [];
        const created = await repo.create(userId, { ...note, tags: ownedTags } as NewTierNote<C>, op?.editedAt);
        if (ownedTags.length > 0) await touchTags(userId, ownedTags);
        await reconcileFiles(userId);
        return created;
      };
      /** Why the note may not be created, if so; throws where one stands already. */
      const refusal = async (id: string | undefined): Promise<'expired' | 'moved' | null> => {
        const fate = id ? await fateOf(userId, tier, id) : 'unknown';
        if (fate === 'present') throw taken();
        return fate === 'expired' || fate === 'moved' ? fate : null;
      };

      if (!op) {
        if (await refusal(note.id)) throw taken();
        return create();
      }
      const answer = await once(userId, op, 'create', async () => {
        const reason = await refusal(note.id);
        if (note.id && reason) return { noteId: note.id, outcome: 'gone', reason, note: null };
        const created = await create();
        return { noteId: created._id, outcome: 'applied', note: created };
      });
      // An `OpAnswer`; see `onOwned`.
      return answer as unknown as Note;
    });

  /** Resolver for `update`: a new title, body or both. */
  const updateContent = onOwned<Parameters<typeof repo.edit>[2] & { id: string; op?: ContentOp }>(
    'update',
    async (userId, { id, op, ...patch }) => {
      const edited = await repo.edit(userId, id, patch as Parameters<typeof repo.edit>[2], op);
      await reconcileFiles(userId);
      return edited ?? { note: null };
    },
  );

  const success = () => ({ success: true as const });

  const procedures = {
    list: protectedProcedure
      .input(listParams)
      .query(({ ctx, input: { tags, ...options } }) => repo.list(ctx.userId, { ...options, tagIds: tags })),

    // Soft-delete (trash). Attachments only this note mentions are queued for
    // deletion with it. Repeating it changes nothing. A text the device had not
    // seen is not deleted with the one it had.
    delete: protectedProcedure.input(z.object({ id: objectId, op: contentOp.optional() })).mutation(
      onOwned(
        'delete',
        async (userId, { id, op }: { id: string; op?: ContentOp }, note) => {
          if (note.deletedAt) return { note };
          if (op && op.baseContentRev !== note.contentRev) return { note, outcome: 'lost' };
          const deleted = await repo.softDelete(userId, id);
          await reconcileFiles(userId);
          return { note: deleted };
        },
        success,
      ),
    ),

    // Restore from trash, with the attachments it mentions.
    restore: protectedProcedure.input(z.object({ id: objectId, op: op.optional() })).mutation(
      onOwned('restore', async (userId, { id }) => {
        const note = await repo.restore(userId, id);
        await reconcileFiles(userId);
        return { note };
      }),
    ),

    setArchived: protectedProcedure
      .input(z.object({ id: objectId, archived: z.boolean(), op: op.optional() }))
      .mutation(
        onOwned('setArchived', async (userId, { id, archived }) => ({
          note: await repo.setArchived(userId, id, archived),
        })),
      ),

    // Snooze: archive the note until a date, after which it lists as active
    // again on its own (see `snoozedUntil` in schema.ts). `null` ends a snooze —
    // sent when a returned note is first opened, or to wake one early.
    setSnooze: protectedProcedure
      // `z.null()` first, for the reason given on `expiresAt` in `_meta.ts`.
      .input(z.object({ id: objectId, until: z.union([z.null(), z.coerce.date()]), op: op.optional() }))
      .mutation(({ ctx, input }) => {
        // A date that passed while the change waited on the device is fine: the
        // note is stored as one whose snooze has run out.
        if (input.until && input.until.getTime() <= Date.now() && !input.op) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Snooze date must be in the future' });
        }
        return onOwned('setSnooze', async (userId, { id, until }: typeof input) => ({
          note: until ? await repo.snooze(userId, id, until) : await repo.wake(userId, id),
        }))({ ctx, input });
      }),

    setColor: protectedProcedure
      .input(z.object({ id: objectId, color: noteColor, op: op.optional() }))
      .mutation(
        onOwned('setColor', async (userId, { id, color }) => ({ note: await repo.setColor(userId, id, color) })),
      ),

    setPattern: protectedProcedure.input(z.object({ id: objectId, pattern: notePattern, op: op.optional() })).mutation(
      onOwned('setPattern', async (userId, { id, pattern }) => ({
        note: await repo.setPattern(userId, id, pattern),
      })),
    ),

    setPosition: protectedProcedure
      .input(z.object({ id: objectId, position: z.number().finite(), op: op.optional() }))
      .mutation(
        onOwned('setPosition', async (userId, { id, position }) => ({
          note: await repo.setPosition(userId, id, position),
        })),
      ),

    setTags: protectedProcedure.input(z.object({ id: objectId, tags: tagIdList, op: op.optional() })).mutation(
      onOwned('setTags', async (userId, { id, tags }) => {
        // Drop ids the user doesn't own (foreign / deleted) before persisting.
        const ownedTags = await getOwnedTagIds(userId, tags);
        const note = await repo.setTags(userId, id, ownedTags);
        await touchTags(userId, ownedTags);
        return { note };
      }),
    ),

    // Pin / expiry / burn in one call; see `resolveMetaUpdate` for how they interact.
    setMeta: protectedProcedure.input(metaInput).mutation(
      onOwned('setMeta', async (userId, input, before) => {
        const note = await repo.setMeta(userId, input.id, resolveMetaUpdate(input));
        // Cancelling a timer that had just run out brings the note back.
        if (before.expiresAt) await reconcileFiles(userId);
        return { note };
      }),
    ),

    versions: router({
      // Full history (oldest → newest) — the only endpoint that ships it.
      list: protectedProcedure.input(z.object({ id: objectId })).query(async ({ ctx, input }) => {
        const history = assertOwner(await repo.getVersions(ctx.userId, input.id), ctx.userId);
        return history.versions;
      }),

      // Idempotent single-version delete.
      delete: protectedProcedure.input(z.object({ id: objectId, versionId: objectId, op: op.optional() })).mutation(
        onOwned(
          'versions.delete',
          async (userId, { id, versionId }) => {
            const note = await repo.deleteVersion(userId, id, versionId);
            if (!note) throw new TRPCError({ code: 'NOT_FOUND', message: 'Not found' });
            await reconcileFiles(userId);
            return { note };
          },
          success,
        ),
      ),

      restore: protectedProcedure.input(z.object({ id: objectId, versionId: objectId, op: op.optional() })).mutation(
        onOwned(
          'versions.restore',
          async (userId, { id, versionId, op }) => {
            const note = await repo.restoreVersion(userId, id, versionId, op?.editedAt);
            if (!note) throw new TRPCError({ code: 'NOT_FOUND', message: 'Version not found' });
            await reconcileFiles(userId);
            return { note };
          },
          ({ note }) => note as Note,
        ),
      ),
    }),
  };

  return { procedures, createNote, updateContent };
}

/**
 * For the tiers whose bodies only the browser can read: it reports the
 * attachments they mention, where that was not recorded when they were saved.
 * Takes no `op`: repeating it changes nothing.
 */
export function reportFilesProcedure<C extends object, V extends Partial<C>>(repo: TierRepo<C, V>) {
  return protectedProcedure
    .input(
      z.object({
        id: objectId,
        /** The note's `updatedAt` as the browser read it; a body saved since is not the one reported on. */
        updatedAt: z.coerce.date(),
        fileIds: fileIdList.optional(),
        versions: z.array(z.object({ id: objectId, fileIds: fileIdList })).max(MAX_VERSIONS),
      }),
    )
    .mutation(({ ctx, input: { id, ...report } }) =>
      withVaultWrite(ctx.userId, async () => {
        assertOwner(await repo.getById(ctx.userId, id), ctx.userId);
        await repo.reportFiles(ctx.userId, id, report);
        await reconcileFiles(ctx.userId);
        return { success: true as const };
      }),
    );
}

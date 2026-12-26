import type { StoredMaterial } from '@/lib/encryptionMaterialStore';
import type { ClientTag, Tier } from '@/lib/tiers';
import { openSyncDatabase, startingWith, type OldKeys, type SyncDatabase, type TagAlias } from './database';
import { keepAnswer, keepTag } from './replica';
import { replaceTagIds, settleTag } from './tagQueue';
import { isTagQueue, type Answer, type AnyQueue, type NoteQueue, type TagQueue } from './types';

/**
 * Where unsent changes are kept: one record per note or tag.
 *
 * Only an explicit sign-out clears it. After an expired session the changes wait
 * here until the same account signs in again.
 */

export type Outbox = ReturnType<typeof openOutbox>;

export function openOutbox({ open, close }: SyncDatabase = openSyncDatabase()) {
  return {
    close,

    all: async (userId: string): Promise<AnyQueue[]> => (await open()).getAllFromIndex('queues', 'byUser', userId),

    /** The accounts whose unsent changes only the vault's keys can open. */
    async sealedOwners(): Promise<string[]> {
      const queues = await (await open()).getAll('queues');
      return [...new Set(queues.flatMap(({ tier, userId }) => (tier === 'notes' || tier === 'tags' ? [] : [userId])))];
    },

    /**
     * Changes the queue of one note and resolves once that is on disk. Reading
     * and writing are one transaction, so tabs cannot undo each other's changes.
     *
     * With `answer`, this device's copy of the note takes it in at the same
     * moment. A change that left the queue first would be nowhere for an instant.
     */
    async update(
      { userId, tier, noteId }: Pick<NoteQueue, 'userId' | 'tier' | 'noteId'>,
      change: (queue: NoteQueue) => NoteQueue,
      answer?: Answer,
    ): Promise<NoteQueue> {
      const tx = (await open()).transaction(['queues', 'notes', 'copies', 'tagAliases'], 'readwrite', {
        durability: 'strict',
      });
      const queues = tx.objectStore('queues');
      const stored = (await queues.get([userId, tier, noteId])) as NoteQueue | undefined;
      const before = stored ?? { userId, tier, noteId, confirmed: null, ops: [] };
      const aliases = await tx.objectStore('tagAliases').getAll(startingWith(userId));
      const after = replaceTagIds(change(before), new Map(aliases.map(({ id, became }) => [id, became])));
      if (after.ops.length > 0) void queues.put(after);
      else if (stored) void queues.delete([userId, tier, noteId]);
      if (answer) await keepAnswer(tx, { userId, tier, id: noteId }, answer);
      await tx.done;
      return after;
    },

    /** The same for a tag. */
    async updateTag(
      { userId, noteId }: Pick<TagQueue, 'userId' | 'noteId'>,
      change: (queue: TagQueue) => TagQueue,
    ): Promise<TagQueue> {
      const tx = (await open()).transaction('queues', 'readwrite', { durability: 'strict' });
      const stored = (await tx.store.get([userId, 'tags', noteId])) as TagQueue | undefined;
      const after = change(stored ?? { userId, tier: 'tags', noteId, confirmed: null, ops: [] });
      if (after.ops.length > 0) void tx.store.put(after);
      else if (stored) void tx.store.delete([userId, 'tags', noteId]);
      await tx.done;
      return after;
    },

    /**
     * Takes in the server's answer about a tag: `tag` as it is there now, or null.
     * If it goes by another id than here, everything that is waiting is changed to
     * that one at the same moment.
     */
    async settleTag(userId: string, id: string, opId: string, tag: ClientTag | null): Promise<void> {
      const tx = (await open()).transaction(['queues', 'tags', 'copies', 'tagAliases'], 'readwrite', {
        durability: 'strict',
      });
      const queues = tx.objectStore('queues');
      const stored = (await queues.get([userId, 'tags', id])) as TagQueue | undefined;
      if (stored) {
        const after = settleTag(stored, opId, tag);
        if (after.ops.length === 0 || after.noteId !== id) void queues.delete([userId, 'tags', id]);
        if (after.ops.length > 0) {
          const other = after.noteId !== id && ((await queues.get([userId, 'tags', after.noteId])) as TagQueue);
          void queues.put(other ? { ...other, ops: [...other.ops, ...after.ops] } : after);
        }
      }
      if (tag && tag._id !== id) {
        void tx.objectStore('tagAliases').put({ userId, id, became: tag._id });
        const became = new Map([[id, tag._id]]);
        for (const queue of await queues.index('byUser').getAll(userId)) {
          if (isTagQueue(queue)) continue;
          const renamed = replaceTagIds(queue, became);
          if (renamed !== queue) void queues.put(renamed);
        }
      }
      await keepTag(tx, userId, id, tag);
      await tx.done;
    },

    tagAliases: async (userId: string): Promise<TagAlias[]> =>
      (await open()).getAll('tagAliases', startingWith(userId)),

    async clear(userId: string, tiers?: readonly Tier[]): Promise<void> {
      const tx = (await open()).transaction(['queues', 'oldKeys', 'tagAliases'], 'readwrite');
      const queues = tx.objectStore('queues');
      for (const key of await queues.index('byUser').getAllKeys(userId)) {
        if (!tiers || (tiers as readonly string[]).includes(key[1])) void queues.delete(key);
      }
      void tx.objectStore('oldKeys').delete(startingWith(userId));
      if (!tiers) void tx.objectStore('tagAliases').delete(startingWith(userId));
      await tx.done;
    },

    keepOldKeys: async (keys: OldKeys): Promise<void> => void (await (await open()).put('oldKeys', keys)),
    oldKeys: async (userId: string, generation: number): Promise<StoredMaterial | undefined> =>
      (await (await open()).get('oldKeys', [userId, generation]))?.material,
    dropOldKeys: async (userId: string): Promise<void> => (await open()).delete('oldKeys', startingWith(userId)),
  };
}

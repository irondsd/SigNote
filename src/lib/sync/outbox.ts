import type { StoredMaterial } from '@/lib/encryptionMaterialStore';
import type { Tier } from '@/lib/tiers';
import { openSyncDatabase, startingWith, type OldKeys, type SyncDatabase } from './database';
import { keepAnswer } from './replica';
import type { Answer, NoteQueue } from './types';

/**
 * Where unsent changes are kept: one record per note.
 *
 * Only an explicit sign-out clears it. After an expired session the changes wait
 * here until the same account signs in again.
 */

export type Outbox = ReturnType<typeof openOutbox>;

export function openOutbox({ open, close }: SyncDatabase = openSyncDatabase()) {
  return {
    close,

    all: async (userId: string): Promise<NoteQueue[]> => (await open()).getAllFromIndex('queues', 'byUser', userId),

    /** The accounts whose unsent changes only the vault's keys can open. */
    async sealedOwners(): Promise<string[]> {
      const queues = await (await open()).getAll('queues');
      return [...new Set(queues.flatMap(({ tier, userId }) => (tier === 'notes' ? [] : [userId])))];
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
      const tx = (await open()).transaction(['queues', 'notes', 'copies'], 'readwrite', { durability: 'strict' });
      const queues = tx.objectStore('queues');
      const stored = await queues.get([userId, tier, noteId]);
      const before = stored ?? { userId, tier, noteId, confirmed: null, ops: [] };
      const after = change(before);
      if (after.ops.length > 0) void queues.put(after);
      else if (stored) void queues.delete([userId, tier, noteId]);
      if (answer) await keepAnswer(tx, { userId, tier, id: noteId }, answer);
      await tx.done;
      return after;
    },

    async clear(userId: string, tiers?: readonly Tier[]): Promise<void> {
      const tx = (await open()).transaction(['queues', 'oldKeys'], 'readwrite');
      const queues = tx.objectStore('queues');
      for (const key of await queues.index('byUser').getAllKeys(userId)) {
        if (!tiers || tiers.includes(key[1])) void queues.delete(key);
      }
      void tx.objectStore('oldKeys').delete(startingWith(userId));
      await tx.done;
    },

    keepOldKeys: async (keys: OldKeys): Promise<void> => void (await (await open()).put('oldKeys', keys)),
    oldKeys: async (userId: string, generation: number): Promise<StoredMaterial | undefined> =>
      (await (await open()).get('oldKeys', [userId, generation]))?.material,
    dropOldKeys: async (userId: string): Promise<void> => (await open()).delete('oldKeys', startingWith(userId)),
  };
}

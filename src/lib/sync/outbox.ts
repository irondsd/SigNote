import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

import type { StoredMaterial } from '@/lib/encryptionMaterialStore';
import type { Tier } from '@/lib/tiers';
import type { NoteQueue } from './types';

/**
 * Where unsent changes are kept: one record per note, in a database of its own.
 *
 * Only an explicit sign-out clears it. After an expired session the changes wait
 * here until the same account signs in again.
 */

/**
 * What the old passphrase needs to open changes that were encrypted before the
 * account's keys were replaced. Exists only while there are such changes.
 */
type OldKeys = { userId: string; generation: number; material: StoredMaterial };

interface SyncDb extends DBSchema {
  queues: { key: [userId: string, tier: Tier, noteId: string]; value: NoteQueue; indexes: { byUser: string } };
  oldKeys: { key: [userId: string, generation: number]; value: OldKeys };
}

const VERSION = 2;

const ofUser = (userId: string) => IDBKeyRange.bound([userId], [userId, []]);

export type Outbox = ReturnType<typeof openOutbox>;

export function openOutbox(name = 'signote-sync') {
  let opening: Promise<IDBPDatabase<SyncDb>> | null = null;

  const open = () => {
    if (opening) return opening;
    const current = openDB<SyncDb>(name, VERSION, {
      upgrade(db, from) {
        if (from < 1) {
          db.createObjectStore('queues', { keyPath: ['userId', 'tier', 'noteId'] }).createIndex('byUser', 'userId');
        }
        if (from < 2) db.createObjectStore('oldKeys', { keyPath: ['userId', 'generation'] });
      },
      // Another tab runs a newer version that has to change the database.
      blocking() {
        void close();
      },
      terminated() {
        opening = null;
      },
    });
    opening = current;
    // Trying again may work, so a failure is not remembered.
    current.catch(() => {
      if (opening === current) opening = null;
    });
    return current;
  };

  const close = async () => {
    const current = opening;
    opening = null;
    (await current?.catch(() => null))?.close();
  };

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
     */
    async update(
      { userId, tier, noteId }: Pick<NoteQueue, 'userId' | 'tier' | 'noteId'>,
      change: (queue: NoteQueue) => NoteQueue,
    ): Promise<NoteQueue> {
      const tx = (await open()).transaction('queues', 'readwrite', { durability: 'strict' });
      const stored = await tx.store.get([userId, tier, noteId]);
      const before = stored ?? { userId, tier, noteId, confirmed: null, ops: [] };
      const after = change(before);
      if (after.ops.length > 0) void tx.store.put(after);
      else if (stored) void tx.store.delete([userId, tier, noteId]);
      await tx.done;
      return after;
    },

    async clear(userId: string, tiers?: readonly Tier[]): Promise<void> {
      const tx = (await open()).transaction(['queues', 'oldKeys'], 'readwrite');
      const queues = tx.objectStore('queues');
      for (const key of await queues.index('byUser').getAllKeys(userId)) {
        if (!tiers || tiers.includes(key[1])) void queues.delete(key);
      }
      void tx.objectStore('oldKeys').delete(ofUser(userId));
      await tx.done;
    },

    keepOldKeys: async (keys: OldKeys): Promise<void> => void (await (await open()).put('oldKeys', keys)),
    oldKeys: async (userId: string, generation: number): Promise<StoredMaterial | undefined> =>
      (await (await open()).get('oldKeys', [userId, generation]))?.material,
    dropOldKeys: async (userId: string): Promise<void> => (await open()).delete('oldKeys', ofUser(userId)),
  };
}

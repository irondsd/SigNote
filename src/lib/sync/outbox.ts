import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

import type { Tier } from '@/lib/tiers';
import type { NoteQueue } from './types';

/**
 * Where unsent changes are kept: one record per note, in a database of its own.
 *
 * Only an explicit sign-out clears it. After an expired session the changes wait
 * here until the same account signs in again.
 */

interface SyncDb extends DBSchema {
  queues: { key: [userId: string, tier: Tier, noteId: string]; value: NoteQueue; indexes: { byUser: string } };
}

const VERSION = 1;

export type Outbox = ReturnType<typeof openOutbox>;

export function openOutbox(name = 'signote-sync') {
  let opening: Promise<IDBPDatabase<SyncDb>> | null = null;

  const open = () => {
    if (opening) return opening;
    const current = openDB<SyncDb>(name, VERSION, {
      upgrade(db) {
        db.createObjectStore('queues', { keyPath: ['userId', 'tier', 'noteId'] }).createIndex('byUser', 'userId');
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

    async clear(userId: string): Promise<void> {
      const tx = (await open()).transaction('queues', 'readwrite');
      for (const key of await tx.store.index('byUser').getAllKeys(userId)) void tx.store.delete(key);
      await tx.done;
    },
  };
}

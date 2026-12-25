import { openDB, type DBSchema, type IDBPDatabase, type StoreNames } from 'idb';

import type { StoredMaterial } from '@/lib/encryptionMaterialStore';
import type { ClientTag, Tier } from '@/lib/tiers';
import type { NoteQueue, Row } from './types';

/**
 * The account's data on this device: what has not been sent (`queues`), and a copy
 * of what the server has (`notes`, `tags`, `copies`). One database, so that an
 * answer can move a change from the one to the other in a single step.
 */

/**
 * What the old passphrase needs to open changes that were encrypted before the
 * account's keys were replaced. Exists only while there are such changes.
 */
export type OldKeys = { userId: string; generation: number; material: StoredMaterial };

export type KeptNote = {
  userId: string;
  tier: Tier;
  id: string;
  note: Row;
  /** `CopyState.batch` when it was stored. */
  batch: string;
};
export type KeptTag = { userId: string; id: string; tag: ClientTag & { rev?: number }; batch: string };

export type CopyState = {
  userId: string;
  /** Where the change feed goes on. */
  cursor: string | null;
  /**
   * The latest full download. Whatever carries an earlier one's mark when it is
   * finished was not in it, and no longer exists.
   */
  batch: string;
  /** Everything the account had has arrived once. Until then a missing note says nothing. */
  complete: boolean;
  /** Rises with every write, so that a page asked for before it can be told from one asked for after. */
  version: number;
  /** The encryption generation of what is here. */
  generation?: number;
  /** The user wants only what changed in this many days. */
  recentDays?: number;
};

export interface SyncDb extends DBSchema {
  queues: { key: [userId: string, tier: Tier, noteId: string]; value: NoteQueue; indexes: { byUser: string } };
  oldKeys: { key: [userId: string, generation: number]; value: OldKeys };
  notes: {
    key: [userId: string, tier: Tier, id: string];
    value: KeptNote;
    indexes: { byBatch: [string, string]; byExpiry: string };
  };
  tags: { key: [userId: string, id: string]; value: KeptTag; indexes: { byBatch: [string, string] } };
  copies: { key: string; value: CopyState };
}

const VERSION = 3;

/** All keys that begin with these parts. */
export const startingWith = (...parts: string[]) => IDBKeyRange.bound(parts, [...parts, []]);

export type SyncDatabase = ReturnType<typeof openSyncDatabase>;

export function openSyncDatabase(name = 'signote-sync') {
  let opening: Promise<IDBPDatabase<SyncDb>> | null = null;

  const open = () => {
    if (opening) return opening;
    const current = openDB<SyncDb>(name, VERSION, {
      upgrade(db) {
        // By name rather than by version: whatever is missing is created.
        const isMissing = (store: StoreNames<SyncDb>) => !db.objectStoreNames.contains(store);
        if (isMissing('queues')) {
          db.createObjectStore('queues', { keyPath: ['userId', 'tier', 'noteId'] }).createIndex('byUser', 'userId');
        }
        if (isMissing('oldKeys')) db.createObjectStore('oldKeys', { keyPath: ['userId', 'generation'] });
        if (isMissing('copies')) db.createObjectStore('copies', { keyPath: 'userId' });
        if (isMissing('notes')) {
          const notes = db.createObjectStore('notes', { keyPath: ['userId', 'tier', 'id'] });
          notes.createIndex('byBatch', ['userId', 'batch']);
          notes.createIndex('byExpiry', 'note.expiresAt');
        }
        if (isMissing('tags')) {
          db.createObjectStore('tags', { keyPath: ['userId', 'id'] }).createIndex('byBatch', ['userId', 'batch']);
        }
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

  return { open, close };
}

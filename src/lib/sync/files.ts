import type { IDBPTransaction } from 'idb';

import { MAX_USER_STORAGE, UNSAVED_UPLOAD_MS } from '@/config/fileConstants';
import { openSyncDatabase, startingWith, type KeptFile, type SyncDatabase, type SyncDb } from './database';

/**
 * Attachments on this device: the ones that have been opened, and those added
 * here that no note on the server has yet.
 */

export type StoredFile = { file: KeptFile; bytes: ArrayBuffer };
export type FileStore = ReturnType<typeof openFileStore>;

type FileTx = IDBPTransaction<SyncDb, ['files', 'fileBytes'], 'readwrite'>;
const isCopy = ({ state }: KeptFile) => state === 'copy';
const now = () => new Date().toISOString();

export function openFileStore({ open }: SyncDatabase = openSyncDatabase(), limit = MAX_USER_STORAGE) {
  const change = async <T>(work: (tx: FileTx) => Promise<T>): Promise<T> => {
    const tx = (await open()).transaction(['files', 'fileBytes'], 'readwrite');
    const result = await work(tx);
    await tx.done;
    return result;
  };
  const remove = (tx: FileTx, { userId, id }: KeptFile) => {
    void tx.objectStore('files').delete([userId, id]);
    void tx.objectStore('fileBytes').delete([userId, id]);
  };
  const removeWhere = (userId: string | undefined, isOver: (file: KeptFile) => boolean) =>
    change(async (tx) => {
      const range = userId === undefined ? undefined : startingWith(userId);
      for (const file of await tx.objectStore('files').getAll(range)) if (isOver(file)) remove(tx, file);
    });
  const update = (userId: string, ids: string[], patch: (file: KeptFile) => Partial<KeptFile> | null) =>
    change(async (tx) => {
      const files = tx.objectStore('files');
      for (const id of ids) {
        const file = await files.get([userId, id]);
        const changed = file && patch(file);
        if (changed) void files.put({ ...file, ...changed });
      }
    });

  return {
    /** What is known of a file here, without its bytes. */
    about: async (userId: string, id: string): Promise<KeptFile | undefined> =>
      (await open()).get('files', [userId, id]),

    async get(userId: string, id: string): Promise<StoredFile | undefined> {
      const tx = (await open()).transaction(['files', 'fileBytes']);
      const [file, bytes] = await Promise.all([
        tx.objectStore('files').get([userId, id]),
        tx.objectStore('fileBytes').get([userId, id]),
      ]);
      await tx.done;
      return file && bytes && { file, bytes };
    },

    /**
     * Stores a file, and makes room by dropping the copies that were not opened for
     * longest. `isAllowed` is asked once nothing can come between the answer and the write.
     */
    keep: (file: Omit<KeptFile, 'at' | 'size'>, bytes: ArrayBuffer, isAllowed = () => true): Promise<void> =>
      change(async (tx) => {
        const { userId, id } = file;
        const all = await tx.objectStore('files').getAll(startingWith(userId));
        if (!isAllowed()) return;
        let total = all.reduce((sum, { size, id: other }) => (other === id ? sum : sum + size), bytes.byteLength);
        const copies = all.filter((other) => isCopy(other) && other.id !== id).sort((a, b) => (a.at < b.at ? -1 : 1));
        for (const oldest of copies) {
          if (total <= limit) break;
          remove(tx, oldest);
          total -= oldest.size;
        }
        if (file.state === 'copy' && total > limit) return;
        void tx.objectStore('files').put({ ...file, size: bytes.byteLength, at: now() });
        void tx.objectStore('fileBytes').put(bytes, [userId, id]);
      }),

    opened: (userId: string, id: string) => update(userId, [id], (file) => (isCopy(file) ? { at: now() } : null)),
    uploaded: (userId: string, id: string) => update(userId, [id], () => ({ state: 'uploaded', at: now() })),
    /** A note on the server has them now. */
    settled: (userId: string, ids: string[]) => update(userId, ids, () => ({ state: 'copy', at: now() })),
    /** The notes that had them are gone from the server, and one that mentions them is about to be sent. */
    neededAgain: (userId: string, ids: string[]) => update(userId, ids, () => ({ state: 'unsent', at: now() })),

    /** Forgets files that were added here for a text that has been given up. */
    drop: (userId: string, ids: string[]) => removeWhere(userId, (file) => ids.includes(file.id) && !isCopy(file)),

    /**
     * Forgets the files no note or change here mentions any more. One that was just
     * added waits for its note as long as it would on the server.
     */
    sweep: (userId: string, isMentioned: (file: KeptFile) => boolean) => {
      const waited = new Date(Date.now() - UNSAVED_UPLOAD_MS).toISOString();
      return removeWhere(userId, (file) => !isMentioned(file) && (isCopy(file) || file.at < waited));
    },

    any: async (userId: string): Promise<boolean> => (await (await open()).count('files', startingWith(userId))) > 0,

    /** Deletes the copies of one account, or everyone's. Unsent files are not part of it. */
    clearCopies: (userId?: string) => removeWhere(userId, isCopy),
    /** Deletes every file of an account, or only the encrypted ones. */
    clear: (userId: string, { encryptedOnly = false } = {}) =>
      removeWhere(userId, (file) => !encryptedOnly || file.encryption !== undefined),
  };
}

import type { IDBPTransaction, StoreNames } from 'idb';
import { v7 as uuidv7 } from 'uuid';

import type { RouterOutputs } from '@/lib/routerOutputs';
import type { ClientTag, Tier } from '@/lib/tiers';
import {
  openSyncDatabase,
  startingWith,
  type CopyState,
  type KeptTag,
  type SyncDatabase,
  type SyncDb,
} from './database';
import { isOver } from './localLists';
import type { Answer, Row } from './types';

/**
 * This device's copy of what the server has, filled from the change feed.
 *
 * It never holds what the server has not said: unsent changes are in the outbox.
 * Nothing is written for an account without a `CopyState`, so a late answer
 * cannot bring back what signing out has deleted.
 */

export type FeedPage = RouterOutputs['sync']['pull'];

const TIER_OF = { note: 'notes', secret: 'secrets', seal: 'seals' } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

const isTooOld = ({ pinned, updatedAt }: Row, { recentDays }: CopyState, now: number) =>
  recentDays !== undefined && !pinned && new Date(updatedAt).getTime() < now - recentDays * DAY_MS;

const blank = (userId: string): CopyState => ({ userId, cursor: null, batch: uuidv7(), complete: false, version: 0 });

type Writing<Stores extends StoreNames<SyncDb>> = IDBPTransaction<SyncDb, Stores[], 'readwrite'>;

/**
 * Whether the copy has heard of something later than `rev` about a note or tag. An
 * answer can take longer than the pages of the feed that were asked for after it,
 * and those do not come again.
 */
const isOvertaken = (rev: number, kept: { rev?: number } | undefined, { upTo = -1 }: CopyState) =>
  kept ? (kept.rev ?? -1) > rev : rev <= upTo;

/** Takes the server's answer to a change into the copy; part of the transaction that takes the change off the queue. */
export async function keepAnswer(
  tx: Writing<'queues' | 'notes' | 'copies' | 'tagAliases'>,
  key: { userId: string; tier: Tier; id: string },
  { note, rev = note?.rev }: Answer,
): Promise<void> {
  const state = await tx.objectStore('copies').get(key.userId);
  // Without a number it says nothing about now, and the feed will.
  if (!state || rev === undefined) return;
  const path: [string, Tier, string] = [key.userId, key.tier, key.id];
  const notes = tx.objectStore('notes');
  if (isOvertaken(rev, (await notes.get(path))?.note, state)) return;
  const now = Date.now();
  if (!note || isOver(note, now) || isTooOld(note, state, now)) void notes.delete(path);
  else void notes.put({ ...key, note, batch: state.batch });
  void tx.objectStore('copies').put({ ...state, version: state.version + 1 });
}

/** The same for a tag. */
export async function keepTag(
  tx: Writing<'queues' | 'tags' | 'copies' | 'tagAliases'>,
  userId: string,
  id: string,
  tag: KeptTag['tag'] | null,
): Promise<void> {
  const state = await tx.objectStore('copies').get(userId);
  if (!state) return;
  const tags = tx.objectStore('tags');
  if (tag) {
    if (isOvertaken(tag.rev ?? -1, (await tags.get([userId, tag._id]))?.tag, state)) return;
    void tags.put({ userId, id: tag._id, tag, batch: state.batch });
    // A tag's id is never used again, so this holds however late it comes.
  } else void tags.delete([userId, id]);
  void tx.objectStore('copies').put({ ...state, version: state.version + 1 });
}

export type Replica = ReturnType<typeof openReplica>;

export function openReplica({ open }: SyncDatabase = openSyncDatabase()) {
  /** The last tier read, for the next page of the same list. */
  let lastRead: { key: string; rows: Row[] } | null = null;

  const state = async (userId: string): Promise<CopyState | undefined> => (await open()).get('copies', userId);

  return {
    state,

    /**
     * Starts or goes on with the account's copy. Wanting more than it was filled
     * with means filling it again. `isAllowed` is asked once nothing can come
     * between the answer and the write.
     */
    async begin(
      userId: string,
      { recentDays, isAllowed = () => true }: { recentDays?: number; isAllowed?: () => boolean } = {},
    ): Promise<CopyState | null> {
      const db = await open();
      if (!isAllowed()) return null;
      const tx = db.transaction('copies', 'readwrite');
      const before = await tx.store.get(userId);
      const { recentDays: hadDays, ...rest } = before ?? blank(userId);
      const isWider = before !== undefined && hadDays !== undefined && (recentDays ?? Infinity) > hadDays;
      const next: CopyState = {
        ...rest,
        ...(recentDays !== undefined && { recentDays }),
        ...(isWider && { cursor: null, complete: false }),
        ...(hadDays !== recentDays && { version: rest.version + 1 }),
      };
      void tx.store.put(next);
      await tx.done;
      return next;
    },

    /**
     * Takes in one page of the feed, with the place to go on from. Returns the
     * copy's state; the page was left out if that is still where it was, because
     * the copy has moved on since `asked`, or has been deleted.
     */
    async apply(asked: CopyState, page: FeedPage): Promise<{ state: CopyState | null; taken: boolean }> {
      const { userId } = asked;
      const tx = (await open()).transaction(['notes', 'tags', 'copies'], 'readwrite');
      const notes = tx.objectStore('notes');
      const tags = tx.objectStore('tags');
      const copies = tx.objectStore('copies');
      const current = await copies.get(userId);
      if (!current || current.cursor !== asked.cursor || current.version !== asked.version) {
        await tx.done;
        return { state: current ?? null, taken: false };
      }
      const next: CopyState = {
        ...current,
        cursor: page.cursor,
        upTo: page.upTo,
        version: current.version + 1,
        generation: page.generation,
        ...(page.reset && { batch: uuidv7() }),
      };
      const { batch } = next;
      const now = Date.now();

      for (const change of page.changes) {
        if (change.kind === 'tag') {
          if ('tag' in change) void tags.put({ userId, id: change.id, tag: change.tag, batch });
          else void tags.delete([userId, change.id]);
          continue;
        }
        const tier = TIER_OF[change.kind];
        const path: [string, Tier, string] = [userId, tier, change.id];
        const note = 'note' in change ? (change.note as Row) : null;
        if (!note || isOver(note, now) || isTooOld(note, next, now)) {
          void notes.delete(path);
          continue;
        }
        const kept = await notes.get(path);
        // What an earlier download left says nothing about a later one: the numbers may have been put back.
        if (kept?.batch === batch && (kept.note.rev ?? -1) > (note.rev ?? -1)) continue;
        void notes.put({ userId, tier, id: change.id, note, batch });
      }

      if (!page.more) {
        const others = [
          IDBKeyRange.bound([userId], [userId, batch], false, true),
          IDBKeyRange.bound([userId, batch], [userId, []], true),
        ];
        for (const range of others) {
          for (const key of await notes.index('byBatch').getAllKeys(range)) void notes.delete(key);
          for (const key of await tags.index('byBatch').getAllKeys(range)) void tags.delete(key);
        }
        next.complete = true;
      }
      void copies.put(next);
      await tx.done;
      return { state: next, taken: true };
    },

    /** The notes of one tier, in no particular order. Some may be over by now. */
    async rows(userId: string, tier: Tier): Promise<Row[]> {
      const tx = (await open()).transaction(['notes', 'copies']);
      const copy = await tx.objectStore('copies').get(userId);
      const key = `${userId} ${tier} ${copy?.batch} ${copy?.version}`;
      if (lastRead?.key === key) return lastRead.rows;
      const kept = copy ? await tx.objectStore('notes').getAll(startingWith(userId, tier)) : [];
      const rows = kept.map(({ note }) => note);
      lastRead = { key, rows };
      return rows;
    },

    tags: async (userId: string): Promise<ClientTag[]> =>
      (await (await open()).getAll('tags', startingWith(userId))).map(({ tag }) => tag),

    /** Deletes what the server would have deleted by now, and what has become too old to be kept. */
    async sweep(userId: string, now = Date.now()): Promise<void> {
      const tx = (await open()).transaction(['notes', 'copies'], 'readwrite');
      const notes = tx.objectStore('notes');
      const copy = await tx.objectStore('copies').get(userId);
      const over = await notes.index('byExpiry').getAllKeys(IDBKeyRange.upperBound(new Date(now).toISOString()));
      for (const key of over) void notes.delete(key);
      let count = over.length;
      if (copy?.recentDays !== undefined) {
        for (const { tier, id, note } of await notes.getAll(startingWith(userId))) {
          if (!isTooOld(note, copy, now)) continue;
          void notes.delete([userId, tier, id]);
          count++;
        }
      }
      if (copy && count > 0) void tx.objectStore('copies').put({ ...copy, version: copy.version + 1 });
      await tx.done;
    },

    /** Deletes the copy of one account, or everyone's. Unsent changes are not part of it. */
    async clear(userId?: string): Promise<void> {
      lastRead = null;
      const range = userId === undefined ? undefined : startingWith(userId);
      const tx = (await open()).transaction(['notes', 'tags', 'copies'], 'readwrite');
      if (userId === undefined) void tx.objectStore('copies').clear();
      else void tx.objectStore('copies').delete(userId);
      for (const store of ['notes', 'tags'] as const) {
        if (range) void tx.objectStore(store).delete(range);
        else void tx.objectStore(store).clear();
      }
      await tx.done;
    },
  };
}

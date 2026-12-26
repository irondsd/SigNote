import type { TagColor } from '@/config/noteStyles';
import type { CachedNote, CachedSealNote, ClientTag, Tier } from '@/lib/tiers';

/** A note of any tier, as lists show it. */
export type Row = Omit<CachedNote, 'content'> &
  Partial<Pick<CachedNote, 'content'> & Pick<CachedSealNote, 'encryptedBody' | 'wrappedNoteKey'>> & {
    /** Only on this device: the body is of this encryption generation, whose keys have been replaced. */
    outdated?: number;
    /** Only on screen: the encryption generation of a body that has not been sent. */
    keys?: number;
  };

/** What `contentRev` watches over: the title, and the body in the form its tier has. */
export type NoteText = Partial<Pick<Row, 'title' | 'content' | 'encryptedBody' | 'wrappedNoteKey' | 'fileIds'>>;

export type NoteMeta = Partial<Pick<Row, 'pinned' | 'expiresAt' | 'burnAfterReading'>>;

/** Something the user did to one note. */
export type Change =
  | { kind: 'create'; note: NoteText & Pick<Row, 'title' | 'color' | 'pattern' | 'tags' | 'position'> }
  | {
      kind: 'content';
      text: NoteText;
      /** Going back to an earlier version: the text it replaces goes into the history, however new it is. */
      keepReplaced?: boolean;
    }
  | { kind: 'dropVersion'; versionId: string }
  /** Whether the note is there at all. */
  | {
      kind: 'delete';
      /** Blocked changes that go with the note. They come back if it stays after all. */
      aside?: PendingOp[];
    }
  | { kind: 'restore' }
  /** Where it is kept. `position` is where ending a snooze puts it, until the server says so itself. */
  | { kind: 'archived'; archived: boolean }
  | { kind: 'snooze'; until: string | null; position?: number }
  | { kind: 'color'; color: string | null }
  | { kind: 'pattern'; pattern: string | null }
  | { kind: 'tags'; tags: string[] }
  | { kind: 'position'; position: number }
  | { kind: 'meta'; meta: NoteMeta };

/**
 * The text a change was based on: the `contentRev` it had, or the unsent change
 * that wrote it, which has no number yet.
 */
export type Base = number | { after: string };

export type Problem = {
  /**
   * - `refused`: the server will not take it as it is.
   * - `moved`: the note has gone up a tier, where this text may not follow unencrypted.
   * - `erased`: the server does not know the note, nor why.
   * - `outdated`: encrypted with keys that have been replaced since.
   */
  reason: 'refused' | 'moved' | 'erased' | 'outdated';
  message?: string;
  /** With `outdated`: the encryption generation that can read it. */
  generation?: number;
};

/** A change on its way to the server. */
export type PendingOp = Change & {
  /** UUIDv7; the server recognises a repeat by it. */
  id: string;
  /** Sorts the changes of all notes. Kept when a newer change takes this one's place. */
  order: string;
  editedAt: string;
  /** For `content` and `delete`. */
  base?: Base;
  /**
   * - `queued`: never sent, so it can still be altered or dropped.
   * - `sent`: at least once. The server may have applied it, so it stays as it is.
   * - `blocked`: refused, and certainly not applied. Waits for the user.
   */
  state: 'queued' | 'sent' | 'blocked';
  failures: number;
  problem?: Problem;
};

/** Everything unsent about one note. Its changes go in order, one at a time. */
export type NoteQueue = {
  userId: string;
  tier: Tier;
  noteId: string;
  /** The note without these changes, as the server last had it. Null if it never did. */
  confirmed: Row | null;
  ops: PendingOp[];
  /** Secrets and Seals: the encryption generation of all ciphertext in here, `outdated` changes aside. */
  generation?: number;
};

/** What an editor knows about the text it started from. */
export type TextSource = {
  contentRev?: number;
  /** The unsent change that wrote it. */
  textOp?: string;
};

/** The server's answer to one change; `OpAnswer` in `server/routers/_tier.ts`. */
export type Answer = {
  outcome: 'applied' | 'won' | 'lost' | 'gone';
  reason: 'deleted' | 'expired' | 'moved' | 'unknown' | null;
  versionId: string | null;
  note: Row | null;
  /** The change number it is true of. */
  rev?: number;
};

// ─── Tags ────────────────────────────────────────────────────────────────────

export type TagChange =
  | { kind: 'create'; name: string; color: TagColor }
  | { kind: 'update'; patch: { name?: string; color?: TagColor } }
  | { kind: 'delete' };

/** Never `blocked`: what the server refuses about a tag is dropped, and said. */
export type TagOp = TagChange &
  Pick<PendingOp, 'id' | 'order' | 'editedAt' | 'failures'> & { state: 'queued' | 'sent' };

/** Everything unsent about one tag. Kept with the notes' queues, so its fields have their names. */
export type TagQueue = {
  userId: string;
  tier: 'tags';
  /** The tag's id. */
  noteId: string;
  confirmed: ClientTag | null;
  ops: TagOp[];
};

export type AnyQueue = NoteQueue | TagQueue;
export const isTagQueue = (queue: AnyQueue): queue is TagQueue => queue.tier === 'tags';
export const isNoteQueue = (queue: AnyQueue): queue is NoteQueue => queue.tier !== 'tags';

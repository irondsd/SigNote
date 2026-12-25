import { and, asc, desc, eq, getTableColumns, gt, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';

import { MAX_VERSIONS, POSITION_STEP, VERSION_COMPRESSION_WINDOW_MS } from '@/config/constants';
import { startTiming } from '@/server/notesTiming';
import { getDb, type Db } from './client';
import { currentRequestGeneration, withVaultRead, withVaultWrite } from './encryptionState';
import { buildListQuery, type ListOptions } from './tierSearch';
import type {
  AnyHeadTable,
  AnyTagTable,
  AnyVersionTable,
  TierHeadTable,
  TierTagTable,
  TierVersionTable,
} from './tierTables';

/**
 * Shared data layer for the three note tiers. The tables differ only in their
 * content columns (plaintext `content` vs `encryptedBody` [+ `wrappedNoteKey`]),
 * so each tier hands over a config and gets back the whole operation set.
 *
 * What it returns is the JSON the API sends: `_id`, camelCase fields, `tags` as
 * an ordered id array. Type parameters: `C` is the tier's content as stored on
 * the head row, `V` the part of it that version history keeps.
 */

type HeadRow<C> = Omit<TierHeadTable['$inferSelect'], 'searchTsv'> & C;
type VersionRow<V> = TierVersionTable['$inferSelect'] & V;

/**
 * A note as the API returns it. `generation` is the encryption generation of
 * the snapshot it was read from.
 */
export type TierNote<C> = Omit<HeadRow<C>, 'id'> & { _id: string; tags: string[]; generation: number };
/** A past version as the API returns it. */
export type TierVersion<V> = {
  _id: string;
  title: string;
  createdAt: Date;
  fileIds: string[] | null;
  generation: number;
} & V;

/** The attachments the browser says a body mentions, for content only it can read. */
type ReportedFiles = { fileIds?: string[] };

export type NewTierNote<C> = {
  /** Minted by the client when content is bound to it; otherwise assigned here. */
  id?: string;
  title: string;
  color?: string | null;
  pattern?: string | null;
  tags?: string[];
} & ReportedFiles &
  C;

export type MetaPatch = { pinned?: boolean; expiresAt?: Date | null; burnAfterReading?: boolean };

/**
 * What an edit does to storage:
 *  - `skip`: nothing changed, so `updatedAt` must not move either;
 *  - `save`: write the head, but history has nothing new to keep;
 *  - `record`: write the head and keep the displaced content as a version.
 */
export type EditOutcome = 'skip' | 'save' | 'record';

export type TierConfig<C> = {
  table: AnyHeadTable;
  versionTable: AnyVersionTable;
  tagTable: AnyTagTable;
  classifyEdit: (head: { title: string } & C, next: { title: string } & C) => EditOutcome;
  /** The attachments a body mentions, or null when it is ciphertext and only the browser can tell. */
  mentionedFiles: (content: C) => string[] | null;
  /** Whether both have the same body, so that what is known about one's attachments holds for the other. */
  sameBody: (a: C, b: C) => boolean;
};

// One-hour grace on top of expiry: while the row still physically exists (the
// cleanup cron hasn't reaped it yet), a user with the note open can still cancel
// the self-destruct. Strict-future filtering happens in `list`.
const EXPIRY_GRACE_MS = 3600_000;

/** Version compression: a displaced head is recorded only if its content stood
 *  for at least the window (or history is empty), so an autosave burst counts
 *  as one version — its final state. Measured against the time of the edit,
 *  not the previous version: comparing two save times drops a burst's last
 *  state no matter how long it stood. */
export function shouldRecordVersion(hasVersions: boolean, snapshotCreatedAt: Date, now: Date = new Date()): boolean {
  return !hasVersions || now.getTime() - snapshotCreatedAt.getTime() >= VERSION_COMPRESSION_WINDOW_MS;
}

export function makeTierRepo<C extends object, V extends Partial<C>>(config: TierConfig<C>) {
  type Head = HeadRow<C>;
  type Note = TierNote<C>;

  // The only place a tier's own tables are narrowed to the shared view. Rows
  // read through it carry the content columns at runtime, hence `as Head`.
  const table = config.table as unknown as TierHeadTable;
  const versions = config.versionTable as unknown as TierVersionTable;
  const tagLinks = config.tagTable as TierTagTable;

  // The generated tsvector is an implementation detail of search — it must
  // never ride along on a head read into the API response.
  const { searchTsv: _searchTsv, ...headColumns } = getTableColumns(table);

  // Everything a version holds besides its own bookkeeping: the title, the
  // tier's versioned content and the attachments it mentions. Snapshots and
  // restores copy exactly these.
  const {
    id: _id,
    seq: _seq,
    userId: _userId,
    noteId: _noteId,
    createdAt: _at,
    ...versioned
  } = getTableColumns(versions);
  const pickVersioned = (row: Head | VersionRow<V>) =>
    Object.fromEntries(Object.keys(versioned).map((key) => [key, row[key as keyof typeof row]])) as {
      title: string;
      fileIds: string[] | null;
    } & V;

  // Ids are unique per account, not globally (see `ownedId` in schema.ts), so
  // every id-addressed statement is also scoped to its owner.
  const headById = (userId: string, id: string) => and(eq(table.userId, userId), eq(table.id, id));
  const versionsOf = (userId: string, noteId: string) => and(eq(versions.userId, userId), eq(versions.noteId, noteId));
  const tagsOf = (userId: string, noteId: string) => and(eq(tagLinks.userId, userId), eq(tagLinks.noteId, noteId));

  const activeById = (userId: string, id: string) =>
    and(headById(userId, id), or(isNull(table.expiresAt), gt(table.expiresAt, new Date(Date.now() - EXPIRY_GRACE_MS))));

  const toNote = ({ id, ...head }: Head, tags: string[], generation = currentRequestGeneration()): Note => ({
    _id: id,
    ...head,
    tags,
    generation,
  });

  const toVersion = (row: VersionRow<V>, generation: number): TierVersion<V> => ({
    _id: row.id,
    ...pickVersioned(row),
    createdAt: row.createdAt,
    generation,
  });

  // Correlate by both owner and note. A scalar array keeps pagination on
  // notes, including untagged ones, and preserves the user's tag order.
  const taggedHeadColumns = (db: Db) => {
    const tags = db
      .select({ id: tagLinks.tagId })
      .from(tagLinks)
      .where(and(eq(tagLinks.userId, table.userId), eq(tagLinks.noteId, table.id)))
      .orderBy(asc(tagLinks.sortOrder));
    return { ...headColumns, tags: sql<string[]>`array_to_json(array(${tags}))` };
  };

  const withTags = async (db: Db, head: Head): Promise<Note> => {
    const links = await db
      .select({ id: tagLinks.tagId })
      .from(tagLinks)
      .where(tagsOf(head.userId, head.id))
      .orderBy(asc(tagLinks.sortOrder));
    return toNote(
      head,
      links.map(({ id }) => id),
    );
  };

  const findHead = async (db: Db, where: SQL | undefined): Promise<Head | undefined> => {
    const [head] = await db.select(headColumns).from(table).where(where).limit(1);
    return head as Head | undefined;
  };

  const updateHead = async (
    db: Db,
    userId: string,
    id: string,
    values: Partial<TierHeadTable['$inferInsert']>,
  ): Promise<Note | null> => {
    const [head] = await db.update(table).set(values).where(headById(userId, id)).returning(headColumns);
    return head ? withTags(db, head as Head) : null;
  };

  const replaceTags = async (db: Db, userId: string, noteId: string, tagIds: string[]): Promise<void> => {
    await db.delete(tagLinks).where(tagsOf(userId, noteId));
    if (tagIds.length > 0) {
      await db.insert(tagLinks).values(tagIds.map((tagId, sortOrder) => ({ userId, noteId, tagId, sortOrder })));
    }
  };

  const hasVersions = async (db: Db, userId: string, noteId: string): Promise<boolean> => {
    const rows = await db.select({ id: versions.id }).from(versions).where(versionsOf(userId, noteId)).limit(1);
    return rows.length > 0;
  };

  /**
   * Keep the head's content as a version, then drop everything beyond the
   * newest MAX_VERSIONS. It is stamped with when that content was *saved* (the
   * head's `updatedAt`), not with when it was displaced.
   */
  const recordVersion = async (db: Db, head: Head): Promise<void> => {
    const { userId, id: noteId, updatedAt } = head;
    await db.insert(versions).values({ ...pickVersioned(head), userId, noteId, createdAt: updatedAt });
    const newest = db
      .select({ id: versions.id })
      .from(versions)
      .where(versionsOf(userId, noteId))
      .orderBy(desc(versions.seq))
      .limit(MAX_VERSIONS);
    await db.delete(versions).where(and(versionsOf(userId, noteId), notInArray(versions.id, newest)));
  };

  const getNextPosition = async (db: Db, userId: string): Promise<number> => {
    const [top] = await db
      .select({ position: table.position })
      .from(table)
      .where(and(eq(table.userId, userId), isNull(table.deletedAt)))
      .orderBy(desc(table.position))
      .limit(1);
    return (top?.position ?? 0) + POSITION_STEP;
  };

  /** Several statements that belong together, under the account's write lock. */
  const writeTransaction = <T>(userId: string, fn: (tx: Db) => Promise<T>): Promise<T> =>
    withVaultWrite(userId, () => getDb().transaction(fn));

  /** A plain metadata change to one note. */
  const patchHead = (userId: string, id: string, values: Partial<TierHeadTable['$inferInsert']>) =>
    withVaultWrite(userId, () => updateHead(getDb(), userId, id, values));

  return {
    create(userId: string, { color, pattern, tags = [], fileIds, ...content }: NewTierNote<C>): Promise<Note> {
      return writeTransaction(userId, async (tx) => {
        const now = new Date();
        const [head] = await tx
          .insert(table)
          .values({
            ...content,
            fileIds: config.mentionedFiles(content as unknown as C) ?? fileIds ?? null,
            userId,
            position: await getNextPosition(tx, userId),
            color,
            pattern,
            createdAt: now,
            updatedAt: now,
          })
          .returning(headColumns);
        if (tags.length > 0) await replaceTags(tx, userId, head.id, tags);
        return toNote(head as Head, tags);
      });
    },

    list(userId: string, options: ListOptions = {}): Promise<Note[]> {
      return withVaultRead(userId, async ({ generation }) => {
        const db = getDb();
        const query = buildListQuery(db, table, tagLinks, userId, options);
        if (!query) return [];

        const finishSql = startTiming('notes_sql');
        const rows = await db
          .select(taggedHeadColumns(db))
          .from(table)
          .where(query.where)
          .orderBy(...query.orderBy)
          .offset(options.offset ?? 0)
          .limit(options.limit ?? 30);
        finishSql?.();

        return rows.map(({ tags, ...head }) => toNote(head as Head, tags, generation));
      });
    },

    getById(userId: string, id: string): Promise<Note | null> {
      return withVaultRead(userId, async ({ generation }) => {
        const db = getDb();
        const [row] = await db.select(taggedHeadColumns(db)).from(table).where(activeById(userId, id)).limit(1);
        if (!row) return null;
        const { tags, ...head } = row;
        return toNote(head as Head, tags, generation);
      });
    },

    /** The full history, oldest first. */
    getVersions(userId: string, id: string): Promise<{ userId: string; versions: TierVersion<V>[] } | null> {
      return withVaultRead(userId, async ({ generation }) => {
        const db = getDb();
        const head = await findHead(db, activeById(userId, id));
        if (!head) return null;
        const rows = await db.select().from(versions).where(versionsOf(userId, id)).orderBy(asc(versions.seq));
        return { userId: head.userId, versions: rows.map((row) => toVersion(row as VersionRow<V>, generation)) };
      });
    },

    // Idempotent: deleting an id that's already gone still resolves to the
    // head. Null only when the parent note itself is missing/expired.
    deleteVersion(userId: string, id: string, versionId: string): Promise<Note | null> {
      return writeTransaction(userId, async (tx) => {
        const head = await findHead(tx, activeById(userId, id));
        if (!head) return null;
        await tx.delete(versions).where(and(versionsOf(userId, id), eq(versions.id, versionId)));
        return withTags(tx, head);
      });
    },

    /**
     * Edit the title and/or content; omitted fields keep their value. What the
     * edit does to `updatedAt` and to history is the tier's `classifyEdit`.
     *
     * A new ciphertext that comes without `fileIds` leaves the attachments it
     * mentions unknown. The displaced body's must not be taken for its own.
     */
    update(
      userId: string,
      id: string,
      { fileIds: reported, ...patch }: Partial<{ title: string } & C> & ReportedFiles,
    ): Promise<Note | null> {
      return writeTransaction(userId, async (tx) => {
        const head = await findHead(tx, headById(userId, id));
        if (!head) return null;

        const provided = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
        const next = { ...head, ...provided };
        const fileIds = config.mentionedFiles(next) ?? reported ?? (config.sameBody(head, next) ? head.fileIds : null);
        const outcome = config.classifyEdit(head, next);
        if (outcome === 'skip') return updateHead(tx, userId, id, { fileIds });
        if (outcome === 'record' && shouldRecordVersion(await hasVersions(tx, userId, id), head.updatedAt)) {
          await recordVersion(tx, head);
        }

        return updateHead(tx, userId, id, { ...provided, fileIds, updatedAt: new Date() });
      });
    },

    /**
     * Fills in the attachments a note and its versions mention, where that was
     * never recorded. What is recorded already stays: it came with the content.
     * `updatedAt` names the content the browser read, in case it has changed.
     */
    reportFiles(
      userId: string,
      id: string,
      report: { updatedAt: Date; fileIds?: string[]; versions: { id: string; fileIds: string[] }[] },
    ): Promise<void> {
      return writeTransaction(userId, async (tx) => {
        if (report.fileIds) {
          await tx
            .update(table)
            .set({ fileIds: report.fileIds })
            .where(and(headById(userId, id), eq(table.updatedAt, report.updatedAt), isNull(table.fileIds)));
        }
        for (const version of report.versions) {
          await tx
            .update(versions)
            .set({ fileIds: version.fileIds })
            .where(and(versionsOf(userId, id), eq(versions.id, version.id), isNull(versions.fileIds)));
        }
      });
    },

    /**
     * Restore a past version into the head. Always records the current head
     * first (so the restore is itself reversible) and bypasses the compression
     * window. The restored version row is left in place — restore is "edit head
     * to match vN", not "move vN to head".
     */
    restoreVersion(userId: string, id: string, versionId: string): Promise<Note | null> {
      return writeTransaction(userId, async (tx) => {
        const head = await findHead(tx, headById(userId, id));
        if (!head) return null;

        const [version] = await tx
          .select()
          .from(versions)
          .where(and(versionsOf(userId, id), eq(versions.id, versionId)))
          .limit(1);
        if (!version) return null;

        await recordVersion(tx, head);
        return updateHead(tx, userId, id, { ...pickVersioned(version as VersionRow<V>), updatedAt: new Date() });
      });
    },

    softDelete: (userId: string, id: string, deletedAt = new Date()) => patchHead(userId, id, { deletedAt }),
    restore: (userId: string, id: string) => patchHead(userId, id, { deletedAt: null }),

    // Archiving or unarchiving by hand ends any snooze: a date left behind
    // would pull a deliberately archived note back out, or sit on an active one.
    setArchived: (userId: string, id: string, archived: boolean) =>
      patchHead(userId, id, { archived, snoozedUntil: null }),
    snooze: (userId: string, id: string, until: Date) => patchHead(userId, id, { archived: true, snoozedUntil: until }),
    /**
     * End a snooze — on first open of a note whose date has passed, or early
     * ("wake now"). The note becomes an ordinary active one at the top of the
     * list, where it already appeared while due. A note that is not snoozed is
     * returned untouched, so a stale or repeated call cannot unarchive or
     * reorder anything.
     */
    wake: (userId: string, id: string): Promise<Note | null> =>
      writeTransaction(userId, async (tx) => {
        const head = await findHead(tx, headById(userId, id));
        if (!head) return null;
        if (head.snoozedUntil == null) return withTags(tx, head);
        const position = await getNextPosition(tx, userId);
        return updateHead(tx, userId, id, { archived: false, snoozedUntil: null, position });
      }),

    setColor: (userId: string, id: string, color: string | null) => patchHead(userId, id, { color }),
    setPattern: (userId: string, id: string, pattern: string | null) => patchHead(userId, id, { pattern }),
    setPosition: (userId: string, id: string, position: number) => patchHead(userId, id, { position }),
    setMeta: (userId: string, id: string, patch: MetaPatch) => patchHead(userId, id, patch),
    setTags: (userId: string, id: string, tagIds: string[]): Promise<Note | null> =>
      writeTransaction(userId, async (tx) => {
        const head = await findHead(tx, headById(userId, id));
        if (!head) return null;
        await replaceTags(tx, userId, id, tagIds);
        return toNote(head, tagIds);
      }),
  };
}

export type TierRepo<C extends object, V extends Partial<C>> = ReturnType<typeof makeTierRepo<C, V>>;

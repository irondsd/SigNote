import { unionAll } from 'drizzle-orm/pg-core';
import { and, asc, count, getTableColumns, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';

import { autoTagColor, TAG_COLORS, type TagColor } from '@/config/noteStyles';
import { normalizeTagName } from '@/lib/tagName';
import { leaveTombstones, nextRev } from '@/db/changes';
import { getDb } from '@/db/client';
import { VaultConflictError, withVaultRead, withVaultWrite } from '@/db/encryptionState';
import {
  noteTags,
  notes,
  sealNoteTags,
  sealNotes,
  secretNoteTags,
  secretNotes,
  syncTombstones,
  tags,
} from '@/db/schema';

export type TagRow = {
  _id: string;
  userId: string;
  name: string;
  color: TagColor;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  rev: number;
};

type RawTag = typeof tags.$inferSelect;

export const mapTag = (row: RawTag): TagRow => ({
  _id: row.id,
  userId: row.userId,
  name: row.name,
  color: row.color as TagColor,
  lastUsedAt: row.lastUsedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  rev: row.rev,
});

// Postgres unique-constraint violation (SQLSTATE 23505), raised when a
// concurrent write wins the { userId, name } uniqueness race. Drizzle may wrap
// the driver error, so walk the cause chain.
export function isDuplicateKeyError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && (current as { code: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A device's time, unless it lies in the future. */
const notAfter = (time: Date | undefined, now: Date) => (time && time < now ? time : now);

function isValidTagColor(color: unknown): color is TagColor {
  return typeof color === 'string' && (TAG_COLORS as readonly string[]).includes(color);
}

/** Fetch the picker and usage counts under one generation check and account lock. */
export const listTagsWithCounts = async (userId: string) =>
  withVaultRead(userId, async () => {
    const db = getDb();
    const now = new Date();
    // Match list visibility across all three tiers. A portable note id may
    // exist in several accounts, so join on the owner as well.
    const usage = (
      join: typeof noteTags | typeof secretNoteTags | typeof sealNoteTags,
      parent: typeof notes | typeof secretNotes | typeof sealNotes,
    ) =>
      db
        .select({ tagId: join.tagId })
        .from(join)
        .innerJoin(parent, and(eq(join.userId, parent.userId), eq(join.noteId, parent.id)))
        .where(
          and(
            eq(parent.userId, userId),
            isNull(parent.deletedAt),
            or(isNull(parent.expiresAt), gt(parent.expiresAt, now)),
          ),
        );

    const references = unionAll(
      usage(noteTags, notes),
      usage(secretNoteTags, secretNotes),
      usage(sealNoteTags, sealNotes),
    ).as('tag_references');

    const rows = await db
      .select({ ...getTableColumns(tags), uses: count(references.tagId) })
      .from(tags)
      .leftJoin(references, eq(tags.id, references.tagId))
      .where(eq(tags.userId, userId))
      .groupBy(tags.id)
      .orderBy(sql`${tags.lastUsedAt} DESC NULLS LAST`, asc(tags.name));

    const counts: Record<string, number> = {};
    for (const row of rows) {
      if (row.uses > 0) counts[row.id] = row.uses;
    }
    return { tags: rows.map(mapTag), counts };
  });

/**
 * Bump `lastUsedAt` so these tags float to the top of the picker. Usage
 * tracking is best-effort: a failure here must not fail the note save it
 * accompanies. Fencing conflicts are security state, though, and do escape.
 */
export async function touchTags(userId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await withVaultWrite(userId, async () => {
    try {
      const db = getDb();
      const rev = await nextRev(db, userId);
      await db.update(tags).set({ lastUsedAt: new Date(), rev }).where(inArray(tags.id, ids));
    } catch (err) {
      if (err instanceof VaultConflictError) throw err;
    }
  });
}

/**
 * Deliberately not scoped to an owner, so a caller can tell a foreign tag (403)
 * from a missing one (404). Check `userId` on the result before using it.
 */
export async function getTagById(id: string): Promise<TagRow | null> {
  const read = async () => {
    const [row] = await getDb().select().from(tags).where(eq(tags.id, id)).limit(1);
    return row ? mapTag(row) : null;
  };
  const tag = await read();
  return tag ? withVaultRead(tag.userId, read) : null;
}

// Subset of `ids` owned by the user. Used to sanitize a note's incoming tag
// list so a note can never reference a foreign or deleted tag.
export async function getOwnedTagIds(userId: string, ids: string[]): Promise<string[]> {
  const candidates = [...new Set(ids)].filter((id) => id.length > 0);
  if (candidates.length === 0) return [];
  return withVaultRead(userId, async () => {
    const owned = await getDb()
      .select({ id: tags.id })
      .from(tags)
      .where(and(eq(tags.userId, userId), inArray(tags.id, candidates)));
    const ownedSet = new Set(owned.map((t) => t.id));
    // Preserve incoming order, drop anything not owned.
    return candidates.filter((id) => ownedSet.has(id));
  });
}

const findTagByName = async (userId: string, name: string): Promise<TagRow | null> => {
  const [row] = await getDb()
    .select()
    .from(tags)
    .where(and(eq(tags.userId, userId), eq(tags.name, name)))
    .limit(1);
  return row ? mapTag(row) : null;
};

/** Whether a new tag may have this id: no tag has it, in any account, and none of this account's ever had. */
async function isTagIdFree(userId: string, id: string): Promise<boolean> {
  const db = getDb();
  const [taken] = await db.select({ id: tags.id }).from(tags).where(eq(tags.id, id));
  const [gone] = await db
    .select({ id: syncTombstones.id })
    .from(syncTombstones)
    .where(and(eq(syncTombstones.userId, userId), eq(syncTombstones.kind, 'tag'), eq(syncTombstones.id, id)));
  return !taken && !gone;
}

/**
 * Create a tag, or return the existing one if the name is already taken (the
 * picker's "create" path is idempotent). Color defaults to the auto-assigned
 * hue when not supplied.
 *
 * `requestedId` is one the device made. The tag that comes back may have another:
 * that of the existing tag, or a new one if the id cannot be had. Tag ids are
 * unique across accounts, so refusing it instead would say that someone has it.
 * `madeAt` is when that was; a change made right after it has to count as later.
 */
export async function createTag(
  userId: string,
  rawName: string,
  color?: string | null,
  requestedId?: string,
  madeAt?: Date,
): Promise<TagRow> {
  return withVaultWrite(userId, async () => {
    const name = normalizeTagName(rawName);
    const existing = await findTagByName(userId, name);
    if (existing) return existing;
    if (requestedId) {
      // The same request again, for a tag that has been renamed since.
      const [own] = await getDb()
        .select()
        .from(tags)
        .where(and(eq(tags.id, requestedId), eq(tags.userId, userId)));
      if (own) return mapTag(own);
    }
    const id = requestedId && (await isTagIdFree(userId, requestedId)) ? requestedId : undefined;

    const resolvedColor = isValidTagColor(color) ? color : autoTagColor(name);
    try {
      const db = getDb();
      const rev = await nextRev(db, userId);
      const [inserted] = await db
        .insert(tags)
        .values({ id, userId, name, color: resolvedColor, rev, updatedAt: notAfter(madeAt, new Date()) })
        .returning();
      return mapTag(inserted);
    } catch (err) {
      // Lost the race against a concurrent create of the same name — return the winner.
      const winner = isDuplicateKeyError(err) ? await findTagByName(userId, name) : null;
      if (winner) return winner;
      throw err;
    }
  });
}

// Rename and/or recolor in a single write. The name must be pre-normalized and
// pre-checked for uniqueness by the caller; a concurrent rename can still lose
// the race and throw a duplicate-key error (see isDuplicateKeyError).
//
// `made`: when it was made, if that was on a device some time ago. A later
// change made elsewhere in the meantime stays, and is what is returned. Nobody
// else changed it if it is still as the device knew it (`base`), and then the
// times do not matter: they are off by how long each request took.
export async function updateTag(
  userId: string,
  id: string,
  patch: { name?: string; color?: TagColor },
  made?: { editedAt: Date; base?: Date },
): Promise<TagRow | null> {
  return withVaultWrite(userId, async () => {
    const db = getDb();
    const own = and(eq(tags.id, id), eq(tags.userId, userId));
    let at = notAfter(made?.editedAt, new Date());
    if (made) {
      const [current] = await db.select().from(tags).where(own);
      if (!current) return null;
      if (current.updatedAt > at) {
        if (current.updatedAt.getTime() !== made.base?.getTime()) return mapTag(current);
        at = current.updatedAt;
      }
    }
    const rev = await nextRev(db, userId);
    const [row] = await db
      .update(tags)
      .set({ ...patch, updatedAt: at, rev })
      .where(own)
      .returning();
    return row ? mapTag(row) : null;
  });
}

// The join tables' ON DELETE CASCADE detaches the tag from every note, secret
// and seal that carried it. Those get no new `rev`: a device that hears the tag
// is gone ignores its id wherever it still has it.
export async function deleteTag(userId: string, id: string): Promise<void> {
  await withVaultWrite(userId, async () => {
    const db = getDb();
    const deleted = await db
      .delete(tags)
      .where(and(eq(tags.id, id), eq(tags.userId, userId)))
      .returning({ id: tags.id });
    if (deleted.length > 0) {
      await leaveTombstones(db, userId, 'tag', [{ id, reason: 'deleted' }], await nextRev(db, userId));
    }
  });
}

// Whether another tag (besides `excludeId`) already uses this name for the user.
export async function tagNameTaken(userId: string, name: string, excludeId: string): Promise<boolean> {
  return withVaultRead(userId, async () => {
    const holder = await findTagByName(userId, normalizeTagName(name));
    return holder !== null && holder._id !== excludeId;
  });
}

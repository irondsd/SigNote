import { unionAll } from 'drizzle-orm/pg-core';
import { and, asc, count, getTableColumns, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';

import { autoTagColor, TAG_COLORS, type TagColor } from '@/config/noteStyles';
import { getDb } from '@/db/client';
import { withVaultRead, withVaultWrite } from '@/db/encryptionState';
import { noteTags, notes, sealNoteTags, sealNotes, secretNoteTags, secretNotes, tags } from '@/db/schema';

export type TagRow = {
  _id: string;
  userId: string;
  name: string;
  color: TagColor;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type RawTag = typeof tags.$inferSelect;

const mapTag = (row: RawTag): TagRow => ({
  _id: row.id,
  userId: row.userId,
  name: row.name,
  color: row.color as TagColor,
  lastUsedAt: row.lastUsedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export function normalizeTagName(name: string): string {
  // Slice by code points, not UTF-16 units — a plain .slice() could cut an
  // emoji's surrogate pair in half and store a malformed string.
  return [...name.trim().toLowerCase()].slice(0, 50).join('');
}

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

export function isValidTagColor(color: unknown): color is TagColor {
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

// Bump lastUsedAt for the given tags so they float to the top of the picker.
// Fire-and-forget at call sites; never throws.
export async function touchTags(userId: string, ids: string[]): Promise<void>;
export async function touchTags(ids: string[]): Promise<void>;
export async function touchTags(userOrIds: string | string[], maybeIds?: string[]): Promise<void> {
  const userId = typeof userOrIds === 'string' ? userOrIds : null;
  const ids = typeof userOrIds === 'string' ? (maybeIds ?? []) : userOrIds;
  if (ids.length === 0) return;
  const write = async () => {
    try {
      await getDb().update(tags).set({ lastUsedAt: new Date() }).where(inArray(tags.id, ids));
    } catch (err) {
      // Usage tracking is best-effort; a failure here must not fail the note
      // save. Fencing conflicts are security state, though, and must escape.
      if (err instanceof Error && err.name === 'VaultConflictError') throw err;
    }
  };
  if (userId) await withVaultWrite(userId, write);
  else await write();
}

export const getTagById = async (id: string, userId?: string): Promise<TagRow | null> => {
  const read = async () => {
    const rows = await getDb().select().from(tags).where(eq(tags.id, id)).limit(1);
    return rows[0] ? mapTag(rows[0]) : null;
  };
  if (userId) return withVaultRead(userId, read);
  const row = await read();
  return row ? withVaultRead(row.userId, read) : null;
};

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

// Create a tag, or return the existing one if the name is already taken (the
// picker's "create" path is idempotent). Color defaults to the auto-assigned
// hue when not supplied.
export async function createTag(userId: string, rawName: string, color?: string | null): Promise<TagRow> {
  return withVaultWrite(userId, async () => {
    const db = getDb();
    const name = normalizeTagName(rawName);
    const existing = await db
      .select()
      .from(tags)
      .where(and(eq(tags.userId, userId), eq(tags.name, name)))
      .limit(1);
    if (existing[0]) return mapTag(existing[0]);

    const resolvedColor = isValidTagColor(color) ? color : autoTagColor(name);
    try {
      const inserted = await db.insert(tags).values({ userId, name, color: resolvedColor }).returning();
      return mapTag(inserted[0]);
    } catch (err) {
      // Lost the race against a concurrent create of the same name — return the winner.
      if (isDuplicateKeyError(err)) {
        const winner = await db
          .select()
          .from(tags)
          .where(and(eq(tags.userId, userId), eq(tags.name, name)))
          .limit(1);
        if (winner[0]) return mapTag(winner[0]);
      }
      throw err;
    }
  });
}

// Rename and/or recolor in a single write. The name must be pre-normalized and
// pre-checked for uniqueness by the caller; a concurrent rename can still lose
// the race and throw a duplicate-key error (see isDuplicateKeyError).
export async function updateTag(
  id: string,
  patch: { name?: string; color?: TagColor },
  userId?: string,
): Promise<TagRow | null> {
  const existing = userId ? null : await getTagById(id);
  const owner = userId ?? existing?.userId;
  if (!owner) return null;
  return withVaultWrite(owner, async () => {
    const rows = await getDb()
      .update(tags)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(tags.id, id), eq(tags.userId, owner)))
      .returning();
    return rows[0] ? mapTag(rows[0]) : null;
  });
}

// Delete the tag; the join tables' ON DELETE CASCADE detaches it from every
// note/secret/seal that referenced it.
export async function deleteTagAndDetach(id: string, userId?: string): Promise<void> {
  const existing = userId ? null : await getTagById(id);
  const owner = userId ?? existing?.userId;
  if (!owner) return;
  await withVaultWrite(owner, async () => {
    await getDb()
      .delete(tags)
      .where(and(eq(tags.id, id), eq(tags.userId, owner)));
  });
}

// Whether another tag (besides `excludeId`) already uses this name for the user.
export async function tagNameTaken(userId: string, name: string, excludeId: string): Promise<boolean> {
  return withVaultRead(userId, async () => {
    const rows = await getDb()
      .select({ id: tags.id })
      .from(tags)
      .where(and(eq(tags.userId, userId), eq(tags.name, normalizeTagName(name))))
      .limit(1);
    return rows[0] !== undefined && rows[0].id !== excludeId;
  });
}

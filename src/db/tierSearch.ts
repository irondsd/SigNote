import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';

import { MAX_SEARCH } from '@/config/constants';
import type { Db } from './client';
import type { TierHeadTable, TierTagTable } from './tierTables';

export type ListOptions = {
  archived?: boolean;
  limit?: number;
  offset?: number;
  search?: string;
  tagIds?: string[];
  tagMode?: 'or' | 'and';
};

/**
 * Turns a raw search box string into a prefix `tsquery`.
 *
 * Every term gets a `:*` so an incremental search still matches as you type
 * ("groc" finds "groceries"). Terms are reduced to alphanumerics, which both
 * keeps tsquery operators (`&`, `|`, `!`, `:`, parens) from being parsed and
 * makes the string safe to hand to `to_tsquery`. Returns null when nothing
 * searchable is left, which the caller turns into "match nothing".
 */
export function buildPrefixTsQuery(search: string): string | null {
  const terms = search
    .split(/\s+/)
    .map((term) => term.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (terms.length === 0) return null;
  return terms.map((term) => `${term}:*`).join(' & ');
}

/** Matches notes carrying any (`or`) or every one (`and`) of the given tags. */
function taggedWith(db: Db, table: TierHeadTable, tags: TierTagTable, tagIds: string[], mode: 'or' | 'and'): SQL {
  const ofNote = and(eq(tags.userId, table.userId), eq(tags.noteId, table.id), inArray(tags.tagId, tagIds));
  if (mode === 'and') return eq(db.$count(tags, ofNote), tagIds.length);
  return exists(
    db
      .select({ one: sql`1` })
      .from(tags)
      .where(ofNote),
  );
}

/**
 * The `where` and `order by` of a tier's list query, or null when the search
 * reduces to no searchable terms (punctuation only): that matches nothing,
 * rather than silently listing everything.
 */
export function buildListQuery(
  db: Db,
  table: TierHeadTable,
  tags: TierTagTable,
  userId: string,
  { archived, search = '', tagIds = [], tagMode = 'or' }: ListOptions,
): { where: SQL | undefined; orderBy: SQL[] } | null {
  const now = new Date();
  const conditions: (SQL | undefined)[] = [
    eq(table.userId, userId),
    isNull(table.deletedAt),
    or(isNull(table.expiresAt), gt(table.expiresAt, now)),
  ];

  // A snoozed note is archived until its date passes, then lists as active
  // again while still `archived = true` in storage (see `snoozedUntil` in
  // schema.ts). Compared against the clock here, at read time — which is the
  // whole wake-up mechanism.
  const due = and(isNotNull(table.snoozedUntil), lte(table.snoozedUntil, now));
  if (archived === true) {
    conditions.push(eq(table.archived, true), or(isNull(table.snoozedUntil), gt(table.snoozedUntil, now)));
  } else if (archived === false) {
    conditions.push(or(eq(table.archived, false), due));
  }

  if (tagIds.length > 0) conditions.push(taggedWith(db, table, tags, tagIds, tagMode));

  const normalized = search.trim().slice(0, MAX_SEARCH);
  if (!normalized) {
    // Browsing keeps the user's manual ordering. A note back from a snooze
    // leads the unpinned ones until it is opened.
    return { where: and(...conditions), orderBy: [desc(table.pinned), sql`(${due}) desc`, desc(table.position)] };
  }

  const prefixQuery = buildPrefixTsQuery(normalized);
  if (!prefixQuery) return null;

  // Search results rank by relevance — a title hit (weight A) outranks a body
  // hit (weight B) — then fall back to recency.
  const query = sql`to_tsquery('english', ${prefixQuery})`;
  conditions.push(sql`${table.searchTsv} @@ ${query}`);
  return {
    where: and(...conditions),
    orderBy: [desc(table.pinned), sql`ts_rank(${table.searchTsv}, ${query}) desc`, desc(table.updatedAt)],
  };
}

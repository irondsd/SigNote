import { MAX_SEARCH } from '@/config/constants';
import { isInArchive, isSnoozeDue } from '@/lib/snooze';
import type { TierFilters } from '@/lib/tierQueryKey';
import type { Row } from './types';

/**
 * The lists of `buildListQuery` in `src/db/tierSearch.ts`, made from the notes on
 * this device. The two must agree; only searching is simpler here.
 */

export const isOver = ({ deletedAt, expiresAt }: Pick<Row, 'deletedAt' | 'expiresAt'>, now: number): boolean =>
  deletedAt !== null || (expiresAt !== null && new Date(expiresAt).getTime() <= now);

export const hasTags = (note: Row, { mode, tags }: { mode: 'or' | 'and'; tags: string[] }): boolean =>
  mode === 'and' ? tags.every((id) => note.tags.includes(id)) : tags.some((id) => note.tags.includes(id));

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', '#39': "'" };

const textOf = (html: string) =>
  html.replace(/<[^>]*>/g, ' ').replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (_, name: string) => ENTITIES[name]);

const SEPARATORS = /[^\p{L}\p{N}]+/u;

/** What a search looks for, in the form `buildPrefixTsQuery` gives it. */
const termsOf = (search: string): string[] =>
  search
    .trim()
    .slice(0, MAX_SEARCH)
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);

/** "Don't" is found by "dont", "don" and "t". */
const wordsOf = (text: string): string[] => {
  const words = text.toLowerCase().split(/\s+/);
  return [
    ...words.flatMap((word) => word.split(SEPARATORS)),
    ...words.map((word) => word.replace(/[^\p{L}\p{N}]/gu, '')),
  ];
};

const rankFor = (terms: string[], { title, content = '' }: Row): number => {
  if (terms.length === 0) return 0;
  const inTitle = wordsOf(title);
  const missing = terms.filter((term) => !inTitle.some((word) => word.startsWith(term)));
  if (missing.length === 0) return 3;
  // Cheap, and rules out nearly every note before its text is taken apart.
  const lower = content.toLowerCase();
  if (!missing.every((term) => lower.includes(term.slice(0, 1)))) return 0;
  const inBody = wordsOf(textOf(content));
  if (!missing.every((term) => inBody.some((word) => word.startsWith(term)))) return 0;
  return missing.length < terms.length ? 2 : 1;
};

/** 0 for no match, and the more the better: words in the title count for more than words in the text. */
export const searchRank = (note: Row, search: string): number => rankFor(termsOf(search), note);

const time = (value: string | Date) => new Date(value).getTime();
const byId = (a: Row, b: Row) => (a._id < b._id ? 1 : -1);

/** One list of a tier, whole and in order. */
export function listLocally(rows: readonly Row[], filters: TierFilters, now = Date.now()): Row[] {
  const { archived, search = '', tags = [], tagMode = 'or' } = filters;
  const found = rows.filter(
    (note) =>
      !isOver(note, now) &&
      (archived === undefined || isInArchive(note, now) === archived) &&
      (tags.length === 0 || hasTags(note, { mode: tagMode, tags })),
  );
  const pinnedFirst = (a: Row, b: Row) => Number(b.pinned) - Number(a.pinned);

  if (!search.trim()) {
    return found.sort(
      (a, b) =>
        pinnedFirst(a, b) ||
        Number(isSnoozeDue(b, now)) - Number(isSnoozeDue(a, now)) ||
        b.position - a.position ||
        byId(a, b),
    );
  }
  const terms = termsOf(search);
  const ranks = new Map(found.map((note) => [note, rankFor(terms, note)]));
  return found
    .filter((note) => ranks.get(note)! > 0)
    .sort(
      (a, b) =>
        pinnedFirst(a, b) || ranks.get(b)! - ranks.get(a)! || time(b.updatedAt) - time(a.updatedAt) || byId(a, b),
    );
}

import type { Db } from '@/db/client';
import { notes, noteTags, tags, users } from '@/db/schema';
import { noteTier } from '@/db/tiers';
import type { TierFilters } from '@/lib/tierQueryKey';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { randomFrom } from '@/test/random';
import { listLocally, searchRank } from '../localLists';
import type { Row } from '../types';

/** One set of notes, listed by Postgres and by the device. */

const OWNER = 'owner';
const DAY = 24 * 60 * 60 * 1000;
const WORDS = ['bakker', 'kaas', 'melk', 'brood', 'zout', 'peper'];
const TAGS = ['t1', 't2', 't3'];

let db: Db;
let rows: Row[];
beforeAll(async () => {
  db = await setupTestDb();
  await resetTestDb(db);
  await db.insert(users).values({ id: OWNER, displayName: 'Owner' });
  await db.insert(tags).values(TAGS.map((id) => ({ id, userId: OWNER, name: id, color: 'red' })));
  const random = randomFrom(7);
  const some = (chance: number) => random() < chance;
  const day = () => new Date(Date.now() + (random() - 0.5) * 10 * DAY);
  const words = (count: number) => Array.from({ length: count }, () => WORDS[Math.floor(random() * WORDS.length)]);
  const made = Array.from({ length: 200 }, (_, index) => {
    const archived = some(0.5);
    return {
      id: `n${index}`,
      userId: OWNER,
      title: words(1).join(' '),
      content: `<p>${words(2).join('</p><p>')}</p>`,
      position: Math.floor(random() * 1e9),
      pinned: some(0.1),
      archived,
      // Only an archived note is ever snoozed.
      snoozedUntil: archived && some(0.5) ? day() : null,
      expiresAt: some(0.2) ? day() : null,
      deletedAt: some(0.1) ? day() : null,
      updatedAt: day(),
    };
  });
  await db.insert(notes).values(made);
  const links = made.flatMap(({ id }) =>
    TAGS.filter(() => some(0.4)).map((tagId, sortOrder) => ({ userId: OWNER, noteId: id, tagId, sortOrder })),
  );
  await db.insert(noteTags).values(links);
  // Everything, to see that the device leaves out by itself what is over.
  const all = await noteTier.readMany(
    OWNER,
    made.map(({ id }) => id),
    0,
  );
  rows = (JSON.parse(JSON.stringify(all)) as Row[]).sort(() => random() - 0.5);
});
afterAll(teardownTestDb);

const onServer = async ({ tags: tagIds, ...filters }: TierFilters) =>
  (await noteTier.list(OWNER, { ...filters, tagIds, limit: 1000 })).map(({ _id }) => _id);
const onDevice = (filters: TierFilters) => listLocally(rows, filters).map(({ _id }) => _id);

describe('the device lists the same as the server', () => {
  const views = [{ archived: false }, { archived: true }, {}];
  const tagFilters: TierFilters[] = [
    {},
    { tags: ['t1'] },
    { tags: ['t1', 't3'], tagMode: 'or' },
    { tags: ['t1', 't3'], tagMode: 'and' },
  ];
  const cases = views.flatMap((view) => tagFilters.map((filter) => ({ ...view, ...filter })));

  it.each(cases)('in the same order: %j', async (filters) => {
    const expected = await onServer(filters);
    expect(expected.length).toBeGreaterThan(5);
    expect(onDevice(filters)).toEqual(expected);
  });

  it.each(['kaa', 'kaas', 'kaas melk', 'br bak', 'MELK', 'melk!', 'aas', '!?'])('for a search: %s', async (search) => {
    for (const view of views) {
      expect(onDevice({ ...view, search }).sort()).toEqual((await onServer({ ...view, search })).sort());
    }
  });

  it('and puts pinned notes first in a search, then those with the word in the title', async () => {
    const found = listLocally(rows, { search: 'zout' });
    const places = found.map(({ pinned, title }) => (pinned ? 0 : 2) + (title === 'zout' ? 0 : 1));
    expect(places).toEqual([...places].sort());
    expect(new Set(places)).toEqual(new Set([0, 1, 2, 3]));
  });
});

describe('searchRank', () => {
  const note = (title: string, content?: string) => ({ title, content }) as Row;

  it('reads the text, not its markup', () => {
    expect(searchRank(note('', '<p class="lead">fish &amp; chips</p>'), 'lead')).toBe(0);
    expect(searchRank(note('', '<p>fish &amp; chips</p>'), 'amp')).toBe(0);
    expect(searchRank(note('', '<p>fish</p><p>chips</p>'), 'chips fish')).toBeGreaterThan(0);
  });

  it('finds words with punctuation in them, and other alphabets', () => {
    for (const search of ["don't", 'dont', 'don']) expect(searchRank(note("Don't forget"), search)).toBeGreaterThan(0);
    expect(searchRank(note('Молоко и хлеб'), 'мол')).toBeGreaterThan(0);
  });

  it('a Secret is found by its title only', () => {
    expect(searchRank(note('Bank'), 'ban')).toBeGreaterThan(0);
    expect(searchRank(note('Bank'), 'pin')).toBe(0);
  });
});

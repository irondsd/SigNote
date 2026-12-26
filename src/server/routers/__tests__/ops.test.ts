import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { cleanupExpiredRows } from '@/controllers/cleanup';
import type { Db } from '@/db/client';
import { fileAttachments, syncReceipts, tags, users, type NoteTier } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import type { OpAnswer } from '../_tier';
import { notesRouter } from '../notes';
import { otpRouter } from '../otp';
import { sealsRouter } from '../seals';
import { secretsRouter } from '../secrets';
import { syncRouter } from '../sync';
import { tagsRouter } from '../tags';

const userId = 'owner';
let caller = userId;

jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: caller, sid: 'sid', provider: 'siwe' }),
}));

const ctx = () => ({ req: new Request('http://localhost/api/trpc') }) as never;
const sync = syncRouter.createCaller(ctx);
const tagApi = tagsRouter.createCaller(ctx);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cipher = (text: string) => ({ alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: btoa(text) });

type Input = Record<string, unknown>;
/** The tiers differ in their bodies only, which `body` hides; so one loose type does for all three. */
type Api = Record<string, (input: Input) => Promise<never>> & {
  versions: Record<string, (input: Input) => Promise<never>>;
};
type Note = OpAnswer<{ content?: string; encryptedBody?: { ciphertext: string } | null }>['note'] & object;
type Answer = Omit<OpAnswer<unknown>, 'note'> & { note: Note | null };

const TIERS = [
  { tier: 'note', router: notesRouter, body: (text: string): Input => ({ content: text }) },
  { tier: 'secret', router: secretsRouter, body: (text: string): Input => ({ encryptedBody: cipher(text) }) },
  { tier: 'seal', router: sealsRouter, body: (text: string): Input => ({ encryptedBody: cipher(text) }) },
] as const;
const textOf = (note: Note | null | undefined) =>
  note?.content ?? (note?.encryptedBody ? atob(note.encryptedBody.ciphertext) : undefined);

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(async () => {
  await resetTestDb(db);
  await db.insert(users).values([
    { id: 'owner', displayName: 'Owner' },
    { id: 'other', displayName: 'Other' },
  ]);
  caller = userId;
  useManualClock();
});
afterEach(() => {
  jest.useRealTimers();
});

const pullAll = async (cursor: string | null) => {
  const changes = [];
  for (;;) {
    const page = await sync.pull({ cursor, account: userId });
    changes.push(...page.changes);
    cursor = page.cursor;
    if (!page.more) return { changes, cursor };
  }
};

describe.each(TIERS)('operations on a $tier', ({ tier, router, body }) => {
  const api = router.createCaller(ctx) as unknown as Api;
  const { heads, versions, tags: links } = TIER_TABLES[tier as NoteTier];

  const op = (more: Input = {}) => ({ id: uuidv7(), editedAt: new Date(), ...more });
  const call = (path: string, input: Input): Promise<unknown> => {
    const [group, name] = path.split('.');
    return name ? api.versions[name](input) : api[group](input);
  };
  const send = (path: string, input: Input) => call(path, input) as Promise<Answer>;
  const create = (text: string, more: Input = {}) =>
    api.create({ title: 'title', ...body(text), ...more }) as Promise<Note>;
  const update = (id: string, text: string) => api.update({ id, ...body(text) }) as Promise<Note>;
  const head = async (id: string) => (await db.select().from(heads).where(eq(heads.id, id)))[0];
  const history = async (id: string) => (await api.versions.list({ id })) as (Note & { createdAt: Date })[];
  const stored = async () => ({
    heads: await db.select().from(heads).orderBy(heads.id),
    versions: await db.select().from(versions).orderBy(versions.seq),
    links: await db.select().from(links),
  });

  /** Every mutation of the tier, with something for it to change. */
  type World = { id: string; versionId: string; contentRev: number; tagId: string };
  const MUTATIONS: Record<
    string,
    { input: (world: World) => Input; content?: true; before?: (id: string) => unknown }
  > = {
    create: { input: ({ tagId }) => ({ id: uuidv7(), title: 'new', ...body('new'), tags: [tagId] }), content: true },
    update: { input: ({ id }) => ({ id, ...body('edited') }), content: true },
    delete: { input: ({ id }) => ({ id }) },
    restore: { input: ({ id }) => ({ id }), before: (id) => api.delete({ id }) },
    setArchived: { input: ({ id }) => ({ id, archived: true }) },
    setSnooze: { input: ({ id }) => ({ id, until: new Date(Date.now() + DAY) }) },
    setColor: { input: ({ id }) => ({ id, color: 'red' }) },
    setPattern: { input: ({ id }) => ({ id, pattern: 'dots' }) },
    setPosition: { input: ({ id }) => ({ id, position: 7 }) },
    setTags: { input: ({ id, tagId }) => ({ id, tags: [tagId] }) },
    setMeta: { input: ({ id }) => ({ id, pinned: true }) },
    'versions.delete': { input: ({ id, versionId }) => ({ id, versionId }) },
    'versions.restore': { input: ({ id, versionId }) => ({ id, versionId }), content: true },
  };
  // Tells the server which attachments a body mentions: no device shows that.
  const NOT_A_CHANGE = tier === 'note' ? [] : ['reportFiles'];

  const makeWorld = async (): Promise<World> => {
    const tag = await tagApi.create({ name: 'tag' });
    const { _id: id } = await create('first');
    advance(HOUR);
    const { contentRev } = await update(id, 'second');
    advance(HOUR);
    const [version] = await history(id);
    return { id, versionId: version._id, contentRev, tagId: tag._id };
  };

  describe('with attachments the device could not upload', () => {
    const addFile = async (over: Partial<typeof fileAttachments.$inferInsert> = {}) => {
      const values = { userId, s3Key: 'key', filename: 'a.png', size: 1, mimeType: 'image/png', ...over };
      const [{ id }] = await db.insert(fileAttachments).values(values).returning({ id: fileAttachments.id });
      return id;
    };

    it.each(['create', 'update'])('%s is refused the first time, and nothing is changed', async (path) => {
      const { _id } = await create('before');
      const id = path === 'create' ? uuidv7() : _id;
      const before = await stored();
      const elsewhere = await addFile({ userId: 'other' });
      const cleanedUp = await addFile({ deletedAt: new Date(), storageDeletedAt: new Date() });
      const neverArrived = await addFile({ uploading: true });
      for (const file of [uuidv7(), elsewhere, cleanedUp, neverArrived]) {
        const request = { id, ...body('with a file'), op: op({ baseContentRev: 1, files: [file] }) };
        await expect(send(path, request)).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'FILES_MISSING' });
      }
      expect(await stored()).toEqual(before);
      expect(await db.select().from(syncReceipts)).toEqual([]);
    });

    it('is applied if the server still has them, and answered again when it has not', async () => {
      const file = await addFile({ deletedAt: new Date() });
      const mentions = tier === 'note' ? { content: `<img data-file-id="${file}">` } : { fileIds: [file] };
      const request = { id: uuidv7(), title: 't', ...body(''), ...mentions, op: op({ files: [file] }) };
      expect(await send('create', request)).toMatchObject({ outcome: 'applied' });
      expect((await db.select().from(fileAttachments))[0]).toMatchObject({ deletedAt: null, noteId: request.id });
      await db.delete(fileAttachments);
      expect(await send('create', request)).toMatchObject({ outcome: 'applied', note: { _id: request.id } });
    });
  });

  it('say how recent they are, unless they cannot', async () => {
    const { _id: id } = await create('text');
    const remove = { id, op: op({ baseContentRev: (await head(id)).contentRev }) };
    expect(await send('delete', remove)).toMatchObject({ rev: (await head(id)).rev });
    await db.delete(heads);
    const { cursor } = await pullAll(null);
    // The note has been removed since.
    expect(await send('delete', remove)).toMatchObject({ note: null, rev: Number(cursor?.split('.')[1]) });
    const recolor = { id, color: 'red', op: op() };
    expect(await send('setColor', recolor)).toMatchObject({ outcome: 'gone', rev: expect.any(Number) });
    await create('back', { id, op: op() });
    const repeated = await send('setColor', recolor);
    expect(repeated).toMatchObject({ outcome: 'gone', note: null });
    expect(repeated.rev).toBeUndefined();
  });

  it('are all covered here', () => {
    const procedures = Object.entries(router._def.procedures as unknown as Record<string, { _def: { type: string } }>);
    const mutations = procedures.filter(([, procedure]) => procedure._def.type === 'mutation').map(([path]) => path);
    expect(mutations.sort()).toEqual([...Object.keys(MUTATIONS), ...NOT_A_CHANGE].sort());
  });

  describe.each(Object.entries(MUTATIONS))('%s', (path, { input, content, before }) => {
    it('gets a change number and reaches other devices', async () => {
      const world = await makeWorld();
      await before?.(world.id);
      const request = input(world);
      const id = request.id as string;
      const { cursor } = await pullAll(null);
      const old = await head(id);

      advance(MINUTE);
      await call(path, request);
      const now = await head(id);
      expect(now.rev).toBeGreaterThan(old?.rev ?? 0);
      if (content) expect(now.contentRev).toBe(now.rev);
      else expect(now).toMatchObject({ contentRev: old.contentRev, updatedAt: old.updatedAt });

      const { changes } = await pullAll(cursor);
      expect(changes.filter((change) => change.kind === tier)).toEqual([
        path === 'delete'
          ? { kind: tier, id, gone: 'deleted' }
          : { kind: tier, id, note: expect.objectContaining({ _id: id, rev: now.rev }) },
      ]);
    });

    it('is applied once, however often it is sent', async () => {
      const world = await makeWorld();
      await before?.(world.id);
      const request: Input = { ...input(world), op: op({ baseContentRev: world.contentRev }) };

      const first = await send(path, request);
      expect(first).toMatchObject({ outcome: 'applied', note: { _id: request.id } });
      const after = await stored();
      advance(HOUR / 2);
      expect(await send(path, request)).toEqual(first);
      expect(await stored()).toEqual(after);
    });

    it('is told that a note is gone, not refused', async () => {
      if (path === 'create') return;
      const world = await makeWorld();
      await api.delete({ id: world.id });
      advance(DAY);
      await cleanupExpiredRows();
      const request = { ...input(world), op: op({ baseContentRev: world.contentRev }) };
      const gone = { outcome: 'gone', reason: 'deleted', note: null };
      expect(await send(path, request)).toMatchObject(gone);
      expect(await send(path, request)).toMatchObject(gone);
      expect(await stored()).toEqual({ heads: [], versions: [], links: [] });
    });
  });

  it('refuses an operation id used for something else', async () => {
    const { _id: id } = await create('text');
    const same = op();
    await send('setColor', { id, color: 'red', op: same });
    await expect(send('setArchived', { id, archived: true, op: same })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await head(id)).toMatchObject({ archived: false });
  });

  it('records nothing for an operation that fails', async () => {
    const { _id: id } = await create('text');
    const request = { id, versionId: 'missing', op: op() };
    await expect(send('versions.restore', request)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await db.select().from(syncReceipts)).toEqual([]);
  });

  describe('an edit that waited on a device', () => {
    it('is saved as made when it was made, if nothing happened since', async () => {
      const { _id: id, contentRev } = await create('text');
      advance(HOUR);
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      const editedAt = new Date();
      await api.setColor({ id, color: 'red' });
      advance(DAY);
      const { outcome, note } = await send('update', edit);
      expect(outcome).toBe('applied');
      expect(textOf(note)).toBe('offline');
      expect(note).toMatchObject({ updatedAt: editedAt, color: 'red' });
      expect((await history(id)).map(textOf)).toEqual(['text']);
    });

    it('becomes the note if it is the later one, and the other text goes into history', async () => {
      const { _id: id, contentRev } = await create('text');
      advance(HOUR);
      await update(id, 'elsewhere');
      advance(MINUTE);
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      const editedAt = new Date();
      advance(DAY);
      const answer = await send('update', edit);
      expect(answer.outcome).toBe('won');
      expect(textOf(answer.note)).toBe('offline');
      expect(answer.note!.updatedAt).toEqual(editedAt);
      // A minute old: ordinary compression would have dropped it.
      const versions = await history(id);
      expect(versions.map(textOf)).toEqual(['text', 'elsewhere']);
      expect(answer.versionId).toBe(versions[1]._id);
    });

    it('goes into history itself if the other text is later', async () => {
      const { _id: id, contentRev } = await create('text');
      advance(HOUR);
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      const editedAt = new Date();
      advance(MINUTE);
      const other = await update(id, 'elsewhere');
      advance(DAY);
      const answer = await send('update', edit);
      expect(answer.outcome).toBe('lost');
      expect(textOf(answer.note)).toBe('elsewhere');
      expect(answer.note).toMatchObject({ contentRev: other.contentRev, updatedAt: other.updatedAt });
      const versions = await history(id);
      expect(versions.map(textOf)).toEqual(['text', 'offline']);
      expect(versions[1]).toMatchObject({ _id: answer.versionId, createdAt: editedAt });
      // The version is new to other devices.
      expect(answer.note!.rev).toBeGreaterThan(other.rev);
    });

    it('keeps the text it replaces when going back to a version, however new that is', async () => {
      const { _id: id } = await create('text');
      advance(HOUR);
      const { contentRev } = await update(id, 'just written');
      advance(1000);
      const back = { id, ...body('text'), op: op({ baseContentRev: contentRev, keepReplaced: true }) };
      const { outcome, note } = await send('update', back);
      expect([outcome, textOf(note)]).toEqual(['applied', 'text']);
      expect((await history(id)).map(textOf)).toEqual(['text', 'just written']);
    });

    it('is no conflict if both say the same', async () => {
      const { _id: id, contentRev } = await create('text');
      advance(HOUR);
      await update(id, 'same');
      const { outcome } = await send('update', { id, ...body('same'), op: op({ baseContentRev: contentRev }) });
      expect(outcome).toBe('applied');
      expect((await history(id)).map(textOf)).toEqual(['text']);
    });

    it('cannot win by a clock that runs ahead', async () => {
      const { _id: id, contentRev } = await create('text');
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      edit.op.editedAt = new Date(Date.now() + 365 * DAY);
      advance(HOUR);
      await update(id, 'elsewhere');
      const { note } = await send('update', edit);
      expect(note!.updatedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('does not move the note back in time by a clock that runs behind', async () => {
      const note = await create('text');
      const edit = { id: note._id, ...body('offline'), op: op({ baseContentRev: note.contentRev }) };
      edit.op.editedAt = new Date(Date.now() - DAY);
      advance(HOUR);
      const answer = await send('update', edit);
      expect(answer.outcome).toBe('applied');
      expect(answer.note!.updatedAt.getTime()).toBeGreaterThan(note.updatedAt.getTime());
    });

    it('brings back a note that was deleted elsewhere', async () => {
      const { _id: id, contentRev } = await create('text');
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      advance(MINUTE);
      await api.delete({ id });
      const { outcome, note } = await send('update', edit);
      expect({ outcome, text: textOf(note), deletedAt: note!.deletedAt }).toEqual({
        outcome: 'applied',
        text: 'offline',
        deletedAt: null,
      });
    });

    it('can create the note again once the deleted one has been removed', async () => {
      const { _id: id, contentRev } = await create('text');
      await api.delete({ id });
      advance(DAY);
      await cleanupExpiredRows();
      const { cursor } = await pullAll(null);
      const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
      expect(await send('update', edit)).toMatchObject({ outcome: 'gone', reason: 'deleted' });
      const again = await send('create', { id, title: 'title', ...body('offline'), op: op() });
      expect(again).toMatchObject({ outcome: 'applied', note: { _id: id } });
      expect((await pullAll(cursor)).changes).toMatchObject([{ kind: tier, id, note: { _id: id } }]);
    });
  });

  it('without an op, an edit of a note in the trash leaves it there', async () => {
    const { _id: id } = await create('text');
    await api.delete({ id });
    expect((await update(id, 'edited')).deletedAt).not.toBeNull();
  });

  it('does not delete a text the device had not seen', async () => {
    const { _id: id, contentRev } = await create('text');
    const deletion = { id, op: op({ baseContentRev: contentRev }) };
    advance(MINUTE);
    await update(id, 'elsewhere');
    const answer = await send('delete', deletion);
    expect(answer.outcome).toBe('lost');
    expect(textOf(answer.note)).toBe('elsewhere');
    expect(await head(id)).toMatchObject({ deletedAt: null });
  });

  it('deletes a note that was only recoloured elsewhere', async () => {
    const { _id: id, contentRev } = await create('text');
    await api.setColor({ id, color: 'red' });
    expect(await send('delete', { id, op: op({ baseContentRev: contentRev }) })).toMatchObject({ outcome: 'applied' });
    expect((await head(id)).deletedAt).not.toBeNull();
  });

  it.each(['before', 'after'])('a note that destroyed itself stays gone (%s it is removed)', async (when) => {
    const { _id: id, contentRev } = await create('text');
    await api.setMeta({ id, expiresAt: new Date(Date.now() + MINUTE) });
    advance(2 * MINUTE);
    if (when === 'after') {
      advance(DAY);
      await cleanupExpiredRows();
    }
    const gone = { outcome: 'gone', reason: 'expired', note: null };
    const edit = { id, ...body('offline'), op: op({ baseContentRev: contentRev }) };
    expect(await send('update', edit)).toMatchObject(gone);
    expect(await send('setColor', { id, color: 'red', op: op() })).toMatchObject(gone);
    expect(await send('create', { id, title: '', ...body('offline'), op: op() })).toMatchObject(gone);
    await expect(create('offline', { id })).rejects.toMatchObject({ code: 'CONFLICT' });
    const { changes } = await pullAll(null);
    expect(changes).toEqual([{ kind: tier, id, gone: 'expired' }]);
  });

  it('still takes a cancelled timer within the hour', async () => {
    const { _id: id } = await create('text');
    await api.setMeta({ id, expiresAt: new Date(Date.now() + MINUTE) });
    advance(2 * MINUTE);
    const answer = await send('setMeta', { id, expiresAt: null, op: op() });
    expect(answer).toMatchObject({ outcome: 'applied', note: { expiresAt: null } });
  });

  it('takes a snooze that ran out on the way, but only with an op', async () => {
    const { _id: id } = await create('text');
    const until = new Date(Date.now() - MINUTE);
    await expect(call('setSnooze', { id, until })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await send('setSnooze', { id, until, op: op() })).toMatchObject({
      outcome: 'applied',
      note: { archived: true, snoozedUntil: until },
    });
    const active = (await api.list({ archived: false })) as Note[];
    expect(active.map(({ _id }) => _id)).toEqual([id]);
  });

  describe('ids made by the browser', () => {
    it('are kept, and refused a second time', async () => {
      const id = uuidv7();
      expect((await create('one', { id }))._id).toBe(id);
      await expect(create('two', { id })).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(create('two', { id, op: op() })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(textOf(((await api.list({})) as Note[])[0])).toBe('one');
    });

    it('may be the same in another account', async () => {
      const id = uuidv7();
      await create('one', { id });
      caller = 'other';
      expect((await create('two', { id }))._id).toBe(id);
    });

    it('have to look like ids', async () => {
      await expect(create('one', { id: 'temp-1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  it('a new note bears the time it was made', async () => {
    const made = op();
    advance(DAY);
    const { note } = await send('create', { id: uuidv7(), title: '', ...body('text'), op: made });
    expect(note).toMatchObject({ createdAt: made.editedAt, updatedAt: made.editedAt });
  });
});

describe('ids for tags made by the browser', () => {
  it('are kept', async () => {
    const id = uuidv7();
    expect(await tagApi.create({ id, name: 'work' })).toMatchObject({ _id: id, name: 'work' });
  });

  it('give way to an existing tag of that name', async () => {
    const existing = await tagApi.create({ name: 'work' });
    expect((await tagApi.create({ id: uuidv7(), name: 'Work ' }))._id).toBe(existing._id);
  });

  it('are replaced without a word when another account has them', async () => {
    const id = uuidv7();
    await tagApi.create({ id, name: 'theirs' });
    caller = 'other';
    const tag = await tagApi.create({ id, name: 'mine' });
    expect(tag).toMatchObject({ userId: 'other', name: 'mine' });
    expect(tag._id).not.toBe(id);
    expect(await db.select({ name: tags.name }).from(tags).where(eq(tags.id, id))).toEqual([{ name: 'theirs' }]);
  });

  it('name the same tag when repeated after a rename', async () => {
    const id = uuidv7();
    await tagApi.create({ id, name: 'work' });
    await tagApi.update({ id, name: 'job' });
    expect(await tagApi.create({ id, name: 'work' })).toMatchObject({ _id: id, name: 'job' });
  });

  it('are not used again after a deletion', async () => {
    const id = uuidv7();
    await tagApi.create({ id, name: 'work' });
    await tagApi.delete({ id });
    expect((await tagApi.create({ id, name: 'work' }))._id).not.toBe(id);
  });
});

describe('changes of tags that waited on a device', () => {
  const op = () => {
    const now = new Date();
    return { id: uuidv7(), editedAt: now, account: userId };
  };
  const nameOf = async (id: string) => (await db.select().from(tags).where(eq(tags.id, id)))[0]?.name;

  it('stay behind a later one, however often they come', async () => {
    const { _id: id } = await tagApi.create({ name: 'work' });
    advance(MINUTE);
    const earlier = op();
    advance(MINUTE);
    await tagApi.update({ id, name: 'later' });
    advance(HOUR);
    for (let i = 0; i < 2; i++) {
      expect(await tagApi.update({ id, name: 'earlier', op: earlier })).toMatchObject({ name: 'later' });
    }
    expect(await tagApi.update({ id, name: 'latest', op: op() })).toMatchObject({ name: 'latest' });
  });

  it('count if nobody else changed the tag, however long the requests took', async () => {
    const made = op();
    advance(1_000);
    const { _id: id } = await tagApi.create({ id: uuidv7(), name: 'work', op: made });
    // Renamed on the device while the creation was on its way.
    const renamed = { ...op(), editedAt: new Date(made.editedAt.getTime() + 500) };
    const tag = await tagApi.update({ id, name: 'job', op: renamed });
    expect(tag).toMatchObject({ name: 'job' });
    // By the times alone, this one would be earlier.
    const recolored = { ...op(), editedAt: new Date(made.editedAt.getTime() + 400) };
    expect(await tagApi.update({ id, color: 'blue', op: recolored })).not.toMatchObject({ color: 'blue' });
    expect(await tagApi.update({ id, color: 'blue', base: tag!.updatedAt, op: recolored })).toMatchObject({
      name: 'job',
      color: 'blue',
      updatedAt: tag!.updatedAt,
    });
  });

  it('come to nothing when the tag is gone', async () => {
    const { _id: id } = await tagApi.create({ name: 'work' });
    await tagApi.delete({ id, op: op() });
    expect(await tagApi.update({ id, name: 'job', op: op() })).toBeNull();
    expect(await tagApi.delete({ id, op: op() })).toEqual({ success: true });
    await expect(tagApi.update({ id, name: 'job' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('are refused for another account', async () => {
    const { _id: id } = await tagApi.create({ name: 'work' });
    const theirs = { ...op(), account: 'other' };
    for (const call of [
      () => tagApi.create({ name: 'x', op: theirs }),
      () => tagApi.update({ id, name: 'x', op: theirs }),
      () => tagApi.delete({ id, op: theirs }),
    ])
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'ACCOUNT_MISMATCH' });
    expect(await nameOf(id)).toBe('work');
  });
});

/** The cookie is every tab's, and one of them may not know yet that it is somebody else's now. */
describe('a tab that still shows another account', () => {
  const MISMATCH = { code: 'FORBIDDEN', message: 'ACCOUNT_MISMATCH' };
  beforeEach(() => {
    caller = 'other';
  });

  it('is given nothing to store, also from the beginning and with the same generation', async () => {
    await tagApi.create({ name: 'theirs' });
    for (const cursor of [null, '0.0']) {
      await expect(sync.pull({ cursor, account: userId })).rejects.toMatchObject(MISMATCH);
      expect((await sync.pull({ cursor, account: 'other' })).changes).toHaveLength(1);
    }
  });

  it('neither sees nor changes the credentials of the Authenticator', async () => {
    const api = otpRouter.createCaller(ctx);
    const record = { id: uuidv7(), payload: cipher('seed'), position: 1 };
    await api.create({ ...record, account: 'other' });
    const { id } = record;
    const account = userId;
    for (const call of [
      () => api.list({ account }),
      () => api.create({ ...record, id: uuidv7(), account }),
      () => api.update({ id, expectedRevision: 1, color: 'red', account }),
      () => api.reorder({ items: [{ id, position: 2 }], account }),
      () => api.remove({ id, expectedRevision: 1, account }),
    ])
      await expect(call()).rejects.toMatchObject(MISMATCH);
    // A build from before this does not say whom it asks for.
    expect((await api.list()).records).toMatchObject([{ id, revision: 1, color: null, deletedAt: null }]);
  });
});

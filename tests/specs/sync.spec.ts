import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { v7 as uuidv7 } from 'uuid';

import { getOrCreateUserId } from '../fixtures/getOrCreateUserId';
import { seedNotes } from '../fixtures/seedNotes';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { makeAccount } from '../utils/makeAccount';
import { trpcData, trpcMutate, trpcQuery } from '../utils/trpc';

/**
 * The change feed and late edits over HTTP, against a real PostgreSQL and its
 * driver. The rules themselves are covered by the unit tests, on PGlite.
 */

type Change = { kind: string; id: string; gone?: string; note?: { title: string; content?: string; tags: string[] } };
type SyncPage = { changes: Change[]; cursor: string; more: boolean; reset: boolean };
type Answer = { outcome: string; versionId: string | null; note: { content: string; contentRev: number } | null };

async function signedIn(page: Page) {
  const { account } = makeAccount();
  await injectSession(page, await createTestSession(account.address));
  return account.address;
}

async function pull(request: APIRequestContext, account: string, cursor: string | null) {
  const pages: SyncPage[] = [];
  do {
    const response = await trpcQuery(request, 'sync.pull', {
      cursor: pages.at(-1)?.cursor ?? cursor,
      account,
    });
    expect(response.status()).toBe(200);
    pages.push(await trpcData<SyncPage>(response));
  } while (pages.at(-1)!.more);
  return { pages, changes: pages.flatMap(({ changes }) => changes), cursor: pages.at(-1)!.cursor };
}

async function mutate<T>(request: APIRequestContext, path: string, input: unknown) {
  const response = await trpcMutate(request, path, input);
  expect(response.status()).toBe(200);
  return trpcData<T>(response);
}

test('a device downloads everything in pages, then only what changed', async ({ page }) => {
  const address = await signedIn(page);
  await seedNotes(
    address,
    Array.from({ length: 205 }, (_, n) => ({ title: `Note ${n}`, content: `<p>${n}</p>` })),
  );
  const { request } = page;
  const encryptedBody = { alg: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' };
  await mutate(request, 'secrets.create', { title: 'A secret', encryptedBody });

  const userId = await getOrCreateUserId(address);
  const all = await pull(request, userId, null);
  expect(all.pages.map(({ reset, more }) => ({ reset, more }))).toEqual([
    { reset: true, more: true },
    { reset: false, more: false },
  ]);
  expect(new Set(all.changes.map(({ kind, id }) => `${kind} ${id}`)).size).toBe(206);

  const tag = await mutate<{ _id: string }>(request, 'tags.create', { id: uuidv7(), name: 'work' });
  const [first, second] = all.changes;
  await mutate(request, 'notes.setTags', { id: first.id, tags: [tag._id] });
  await mutate(request, 'notes.delete', { id: second.id });

  const next = await pull(request, userId, all.cursor);
  expect(next.pages[0].reset).toBe(false);
  expect(next.changes).toEqual([
    expect.objectContaining({ kind: 'note', id: first.id, note: expect.objectContaining({ tags: [tag._id] }) }),
    expect.objectContaining({ kind: 'tag', id: tag._id }),
    { kind: 'note', id: second.id, gone: 'deleted' },
  ]);
  expect((await pull(request, userId, next.cursor)).changes).toEqual([]);
});

test('an edit that arrives late, and twice, loses no text and is applied once', async ({ page }) => {
  await signedIn(page);
  const { request } = page;
  const id = uuidv7();
  const op = (more = {}) => ({ id: uuidv7(), editedAt: new Date().toISOString(), ...more });
  const created = await mutate<Answer>(request, 'notes.create', { id, title: 'Note', content: 'first', op: op() });
  expect(created).toMatchObject({ outcome: 'applied', note: { content: 'first' } });

  const { contentRev } = created.note!;
  const late = { id, content: 'from the device that was offline', op: op({ baseContentRev: contentRev }) };
  await mutate(request, 'notes.update', { id, content: 'from another device' });

  const answers = await Promise.all([1, 2].map(() => mutate<Answer>(request, 'notes.update', late)));
  expect(answers[1]).toEqual(answers[0]);
  expect(answers[0]).toMatchObject({ outcome: 'lost', note: { content: 'from another device' } });

  const history = await trpcData<{ _id: string; content: string }[]>(
    await trpcQuery(request, 'notes.versions.list', { id }),
  );
  expect(history.map(({ content }) => content)).toEqual(['first', late.content]);
  expect(history[1]._id).toBe(answers[0].versionId);
});

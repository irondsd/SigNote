import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { cleanupExpiredRows } from '@/controllers/cleanup';
import { cleanupDeletedFiles } from '@/controllers/fileCleanup';
import { reconcileAllFiles } from '@/controllers/fileMentions';
import { createFileAttachment, deleteFileAttachment, getFileAttachment, releaseFiles } from '@/controllers/files';
import type { Db } from '@/db/client';
import { fileAttachments, notes, noteVersions, secretNotes, secretNoteVersions, users } from '@/db/schema';
import { TIER_TABLES } from '@/db/tierTables';
import { extractFileIds } from '@/lib/fileIds';
import { notesRouter } from '@/server/routers/notes';
import { secretsRouter } from '@/server/routers/secrets';
import { advance, useManualClock } from '@/test/clock';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import { faults, objects, resetObjectStore } from '@/test/objectStore';
import { randomFrom } from '@/test/random';
import type { EncryptedPayload } from '@/types/crypto';

jest.mock('@/server/storage/s3', () => jest.requireActual('@/test/objectStore').s3);
jest.mock('@/server/auth/routeAuth', () => ({
  ...jest.requireActual('@/server/auth/routeAuth'),
  authenticateRequest: async () => ({ userId: 'owner', sid: 'sid', provider: 'siwe' }),
}));

/**
 * Random sequences of everything a user can do to notes with attachments, with
 * the daily job and storage failures in between. After every step no note may
 * miss a file it mentions, and once things have settled the bucket holds what
 * notes mention and nothing else.
 */

const OWNER = 'owner';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ctx = () => ({ req: new Request('http://localhost/api/trpc') }) as never;
const noteApi = notesRouter.createCaller(ctx);
const secretApi = secretsRouter.createCaller(ctx);

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);

function makeWorld(seed: number) {
  const random = randomFrom(seed);
  const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const chance = (probability: number) => random() < probability;

  // What each ciphertext mentions: known to the browser, and so to this test, but not to the server.
  const sealed = new Map<string, string[]>();
  const encrypt = (ids: string[]): EncryptedPayload => {
    const ciphertext = Buffer.from(`body ${sealed.size}`).toString('base64');
    sealed.set(ciphertext, ids);
    return { alg: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ciphertext };
  };
  const idsIn = (body: EncryptedPayload | null) => (body ? sealed.get(body.ciphertext)! : []);
  const html = (ids: string[]) => `<p>text</p>${ids.map((id) => `<div data-file-id="${id}"></div>`).join('')}`;

  const liveFiles = async () =>
    db
      .select({ id: fileAttachments.id, encrypted: fileAttachments.encrypted })
      .from(fileAttachments)
      .where(and(isNull(fileAttachments.deletedAt), eq(fileAttachments.uploading, false)))
      .orderBy(fileAttachments.id);
  const readable = async (encrypted: boolean) =>
    (await liveFiles()).filter((file) => file.encrypted === encrypted).map(({ id }) => id);
  /** The Secrets whose text or history mentions any of these. */
  const secretsMentioning = async (ids: string[]) => {
    // One that has destroyed itself cannot be opened, even before the daily job gets to it.
    const heads = await db
      .select({ id: secretNotes.id, body: secretNotes.encryptedBody })
      .from(secretNotes)
      .where(or(isNull(secretNotes.expiresAt), gt(secretNotes.expiresAt, new Date(Date.now() - HOUR))));
    const bodies = [
      ...heads,
      ...(await db
        .select({ id: secretNoteVersions.noteId, body: secretNoteVersions.encryptedBody })
        .from(secretNoteVersions)),
    ];
    const mentioning = bodies.filter(({ body }) => idsIn(body).some((id) => ids.includes(id)));
    const reachable = new Set(heads.map(({ id }) => id));
    return [...new Set(mentioning.map(({ id }) => id))].filter((id) => reachable.has(id));
  };
  /** Attachments a user could put in a text: any they can open. Copying one means opening the note it is in. */
  const someFiles = async (encrypted: boolean) => {
    const ids = (await readable(encrypted)).filter(() => chance(0.4));
    if (encrypted) for (const id of await secretsMentioning(ids)) await report(id);
    return ids;
  };
  const anyHead = async (tier: 'note' | 'secret') => {
    const { heads } = TIER_TABLES[tier];
    return pick(
      await db
        .select({ id: heads.id, deletedAt: heads.deletedAt, contentRev: heads.contentRev })
        .from(heads)
        // An hour after its time is up, a note cannot be reached any more.
        .where(or(isNull(heads.expiresAt), gt(heads.expiresAt, new Date(Date.now() - HOUR))))
        .orderBy(heads.id),
    );
  };
  /** From a device that was offline, and half of the time has missed the last edit. */
  const waited = (contentRev: number) => ({
    id: uuidv7(),
    editedAt: new Date(Date.now() - random() * HOUR),
    baseContentRev: chance(0.5) ? contentRev : 0,
  });
  const uploaded = new Map<string, boolean>();
  const upload = async (encrypted: boolean, id?: string) => {
    const buffer = Buffer.alloc(1);
    const iv = encrypted && { encryptionIv: 'AAAAAAAAAAAAAAAA' };
    const file = { id, filename: 'a', size: 1, mimeType: 'image/png', buffer, encrypted, ...iv };
    const { _id } = await createFileAttachment(OWNER, file);
    if (id) expect(_id).toBe(id);
    uploaded.set(_id, encrypted);
  };
  const secretBody = (ids: string[]) => ({ encryptedBody: encrypt(ids), fileIds: ids });

  const steps: Record<string, () => Promise<unknown>> = {
    upload: () => upload(false),
    uploadEncrypted: () => upload(true),
    // The answer got lost, or the note took its time. What became of the first one does not matter.
    uploadAgain: async () => {
      const again = pick([...uploaded]);
      if (again) await upload(again[1], again[0]);
    },
    noteWaitsForItsFile: async () => {
      const encrypted = chance(0.5);
      const id = uuidv7();
      await upload(encrypted, id);
      if (chance(0.5)) await days(Math.ceil(random() * 12));
      if (chance(0.5)) {
        faults.upload = true;
        await upload(encrypted, id).catch(() => undefined);
        faults.upload = false;
      }
      await upload(encrypted, id);
      if (encrypted) await secretApi.create(secretBody([id]));
      else await noteApi.create({ content: html([id]) });
    },
    createNote: async () => noteApi.create({ content: html(await someFiles(false)) }),
    createSecret: async () => secretApi.create(secretBody(await someFiles(true))),
    editNote: async () => {
      const head = await anyHead('note');
      if (head && !head.deletedAt) await noteApi.update({ id: head.id, content: html(await someFiles(false)) });
    },
    editSecret: async () => {
      const head = await anyHead('secret');
      if (head && !head.deletedAt) await secretApi.update({ id: head.id, ...secretBody(await someFiles(true)) });
    },
    // These also bring back a note that was deleted meanwhile.
    editNoteLate: async () => {
      const head = await anyHead('note');
      const content = html(await someFiles(false));
      if (head) await noteApi.update({ id: head.id, content, op: waited(head.contentRev) });
    },
    editSecretLate: async () => {
      const head = await anyHead('secret');
      const body = secretBody(await someFiles(true));
      if (head) await secretApi.update({ id: head.id, ...body, op: waited(head.contentRev) });
    },
    // A browser that has not been reloaded since the release: ticking a checkbox saves without the list.
    tickSecretInOldBrowser: async () => {
      const head = await anyHead('secret');
      if (!head || head.deletedAt) return;
      const [{ body }] = await db
        .select({ body: secretNotes.encryptedBody })
        .from(secretNotes)
        .where(eq(secretNotes.id, head.id));
      const ids = idsIn(body);
      if ((await secretsMentioning(ids)).length === 1)
        await secretApi.update({ id: head.id, encryptedBody: encrypt(ids) });
    },
    openSecret: async () => {
      const head = await anyHead('secret');
      if (head && !head.deletedAt) await report(head.id);
    },
    discardDraft: async () => releaseFiles(OWNER, [...(await someFiles(false)), ...(await someFiles(true))]),
    deleteFile: async () => {
      const id = pick(await readable(chance(0.5)));
      if (id) await deleteFileAttachment(id, OWNER);
    },
    failingUpload: async () => {
      faults.upload = true;
      await expect(upload(chance(0.5))).rejects.toThrow();
      faults.upload = false;
    },
    storageOutage: async () => {
      faults.delete = true;
      await days(1);
      faults.delete = false;
    },
    aDayPasses: () => days(1),
    aWeekPasses: () => days(7),
    aWhilePasses: async () => advance(random() * 12 * HOUR),
  };
  for (const [tier, api, versions] of [
    ['note', noteApi, noteVersions],
    ['secret', secretApi, secretNoteVersions],
  ] as const) {
    const act = (name: string, work: (id: string, deleted: boolean) => Promise<unknown>) => {
      steps[`${name} ${tier}`] = async () => {
        const head = await anyHead(tier);
        if (head) await work(head.id, head.deletedAt !== null);
      };
    };
    const anyVersion = async (noteId: string) =>
      pick(
        await db.select({ id: versions.id }).from(versions).where(eq(versions.noteId, noteId)).orderBy(versions.seq),
      );
    act('delete', (id) => api.delete({ id }));
    steps[`deleteLate ${tier}`] = async () => {
      const head = await anyHead(tier);
      if (head) await api.delete({ id: head.id, op: waited(head.contentRev) });
    };
    act('restore', (id) => api.restore({ id }));
    act('setTimer', async (id, deleted) => {
      if (!deleted) await api.setMeta({ id, expiresAt: new Date(Date.now() + random() * DAY) });
    });
    act('cancelTimer', async (id, deleted) => {
      if (!deleted) await api.setMeta({ id, expiresAt: null });
    });
    act('restoreVersion', async (id, deleted) => {
      const version = await anyVersion(id);
      if (version && !deleted) await api.versions.restore({ id, versionId: version.id });
    });
    act('deleteVersion', async (id, deleted) => {
      const version = await anyVersion(id);
      if (version && !deleted) await api.versions.delete({ id, versionId: version.id });
    });
  }

  async function days(count: number) {
    for (let day = 0; day < count; day++) {
      advance(DAY);
      await daily();
    }
  }

  async function daily() {
    await cleanupExpiredRows();
    await reconcileAllFiles();
    await cleanupDeletedFiles();
  }

  /** What the browser does on opening a Secret: tells what its bodies mention. */
  async function report(id: string) {
    const [head] = await db.select().from(secretNotes).where(eq(secretNotes.id, id));
    const history = await db.select().from(secretNoteVersions).where(eq(secretNoteVersions.noteId, id));
    await secretApi.reportFiles({
      id,
      updatedAt: head.updatedAt!,
      fileIds: idsIn(head.encryptedBody),
      versions: history.map((version) => ({ id: version.id, fileIds: idsIn(version.encryptedBody) })),
    });
  }

  /** Read from the bodies themselves, not from what the server recorded about them. */
  async function mentionedByLiveNotes(): Promise<Set<string>> {
    const live = (table: typeof notes | typeof secretNotes) =>
      and(isNull(table.deletedAt), or(isNull(table.expiresAt), gt(table.expiresAt, new Date())));
    const plain = [
      ...(await db.select({ content: notes.content }).from(notes).where(live(notes))),
      ...(await db
        .select({ content: noteVersions.content })
        .from(noteVersions)
        .innerJoin(notes, eq(notes.id, noteVersions.noteId))
        .where(live(notes))),
    ];
    const encrypted = [
      ...(await db.select({ body: secretNotes.encryptedBody }).from(secretNotes).where(live(secretNotes))),
      ...(await db
        .select({ body: secretNoteVersions.encryptedBody })
        .from(secretNoteVersions)
        .innerJoin(secretNotes, eq(secretNotes.id, secretNoteVersions.noteId))
        .where(live(secretNotes))),
    ];
    return new Set([
      ...plain.flatMap(({ content }) => extractFileIds(content)),
      ...encrypted.flatMap(({ body }) => idsIn(body)),
    ]);
  }

  return { steps, pick, days, report, liveFiles, mentionedByLiveNotes };
}

const storedIds = () => [...objects.keys()].map((key) => key.split('/')[2]);

describe('attachments through random use', () => {
  let consoleError: jest.SpyInstance;
  beforeEach(async () => {
    await resetTestDb(db);
    resetObjectStore();
    await db.insert(users).values({ id: OWNER, displayName: 'Owner' });
    useManualClock();
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    consoleError.mockRestore();
  });

  it.each([1, 2, 3, 4, 5, 6])('loses none and leaves none behind (seed %i)', async (seed) => {
    const { steps, pick, days, report, liveFiles, mentionedByLiveNotes } = makeWorld(seed);
    // What puts attachments into notes comes up more often than the rest.
    const often = [
      'upload',
      'uploadEncrypted',
      'editNote',
      'editSecret',
      'tickSecretInOldBrowser',
      'editNoteLate',
      'editSecretLate',
    ];
    const names = [...Object.keys(steps), ...often, ...often];
    const taken: string[] = [];
    for (let step = 0; step < 100; step++) {
      const name = pick(names)!;
      taken.push(name);
      await steps[name]();
      advance(MINUTE);
      const live = new Set((await liveFiles()).map(({ id }) => id));
      const mentioned = [...(await mentionedByLiveNotes())];
      const missing = mentioned.filter((id) => !live.has(id) || !storedIds().includes(id));
      const any = pick(mentioned);
      if (any && !(await getFileAttachment(any, OWNER))) missing.push(any);
      expect({ missing, after: missing.length ? taken.slice(-10) : [] }).toEqual({ missing: [], after: [] });
    }

    // Every Secret gets opened once, and nothing else happens for a while.
    const secrets = await db.select({ id: secretNotes.id }).from(secretNotes).where(isNull(secretNotes.deletedAt));
    for (const { id } of secrets) await report(id);
    await days(16);
    expect(storedIds().sort()).toEqual([...(await mentionedByLiveNotes())].sort());
    expect(await db.select().from(fileAttachments)).toHaveLength(objects.size);
  });
});

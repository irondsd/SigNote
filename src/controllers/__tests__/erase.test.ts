import { eq, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';

import {
  eraseAccount,
  eraseEncryptionProfile,
  eraseNotes,
  eraseOtp,
  eraseSeals,
  eraseSecrets,
} from '@/controllers/erase';
import type { Db } from '@/db/client';
import * as schema from '@/db/schema';
import type { VaultExportManifest } from '@/lib/vaultBackup/manifest';
import type { VaultImportObjectStore } from '@/server/vaultImport/objectStore';
import { createVaultImportService } from '@/server/vaultImport/service';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';
import type { EncryptedPayload } from '@/types/crypto';

const USER = 'erased-user';
const BYSTANDER = 'bystander';

/**
 * What an erased account may leave behind, and why. Every other table of the
 * schema must hold nothing of it. An entry here is a decision: what stays has to
 * be needed after the account is gone, and has to go by itself if it can.
 */
const KEPT: Record<string, string> = {
  encryption_states: 'the session epoch: without it, tokens signed before the erasure would be valid again',
  auth_sessions: 'revoked, so that a token still in circulation is refused; the daily job deletes them after that',
  file_attachments: 'the deletion queue: a row goes once its stored object is gone',
  rotation_cleanup: 'the deletion queue of a key rotation: a row goes once its stored object is gone',
  encryption_rotations: 'digests and counts only, while rotation_cleanup, which cascades from it, is not empty',
  auth_nonces: 'names no account; expires in minutes, and the daily job deletes it',
  desktop_auth_attempts: 'counts towards a rate limit; expires in minutes, and the daily job deletes it',
  passkey_challenges: 'counts towards a rate limit; expires in minutes, and the daily job deletes it',
  email_sign_in_codes: 'counts towards a rate limit; expires in minutes, and the daily job deletes it',
};

const tables = (Object.values(schema) as unknown[]).filter((value): value is PgTable => is(value, PgTable));

let db: Db;
beforeAll(async () => {
  db = await setupTestDb();
});
afterAll(teardownTestDb);
beforeEach(() => resetTestDb(db));

const cipher: EncryptedPayload = { alg: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' };
const material = {
  version: 1,
  serverShare: 'share',
  salt: 'salt',
  kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, length: 32 },
  keyCheck: cipher,
  vaultKeyId: 'vault-key',
} as const;
const counts = { notes: 1, secrets: 0, seals: 0, authenticators: 0, attachments: 0 };
const selection = { notes: true, secrets: false, seals: false, authenticators: false };
const soon = () => new Date(Date.now() + 60_000);

/** Gives an account at least one row in every table. */
async function fillEveryTable(userId: string) {
  const own = (name: string) => `${userId}-${name}`;
  const expiresAt = soon();

  await db.insert(schema.users).values({ id: userId, displayName: 'Name', email: own('mail@example.com') });
  await db.insert(schema.authIdentities).values({ userId, provider: 'siwe', providerSubject: own('wallet') });
  await db.insert(schema.authSessions).values({ id: own('sid'), userId, provider: 'siwe', expiresAt });
  await db.insert(schema.authNonces).values({ nonce: own('nonce'), expiresAt });
  await db.insert(schema.desktopAuthAttempts).values({
    attemptId: own('attempt'),
    stateHash: 'state',
    codeChallenge: 'challenge',
    codeChallengeMethod: 'S256',
    userId,
    expiresAt,
  });
  await db.insert(schema.emailSignInCodes).values({ email: own('mail@example.com'), codeHash: 'hash', expiresAt });
  await db.insert(schema.passkeyCredentials).values({
    userId,
    credentialId: own('credential'),
    publicKey: 'key',
    aaguid: 'aaguid',
    deviceType: 'singleDevice',
    nickname: 'Laptop',
  });
  await db
    .insert(schema.passkeyChallenges)
    .values({ challenge: own('challenge'), kind: 'register', userId, expiresAt });
  await db.insert(schema.notificationPreferences).values({ userId });
  await db.insert(schema.securityPreferences).values({ userId });
  await db.insert(schema.encryptionStates).values({ userId });
  await db.insert(schema.encryptionProfiles).values({ userId, ...material });
  await db.insert(schema.otpRecords).values({ id: own('otp'), userId, payload: cipher, position: 1 });

  const tagId = own('tag');
  await db.insert(schema.tags).values({ id: tagId, userId, name: 'divorce lawyer', color: 'red' });
  const noteId = own('note');
  const parent = { noteId, userId };
  await db.insert(schema.notes).values({ id: noteId, userId, position: 1 });
  await db.insert(schema.noteVersions).values(parent);
  await db.insert(schema.noteTags).values({ ...parent, tagId });
  await db.insert(schema.secretNotes).values({ id: noteId, userId, position: 1 });
  await db.insert(schema.secretNoteVersions).values(parent);
  await db.insert(schema.secretNoteTags).values({ ...parent, tagId });
  await db.insert(schema.sealNotes).values({ id: noteId, userId, position: 1 });
  await db.insert(schema.sealNoteVersions).values(parent);
  await db.insert(schema.sealNoteTags).values({ ...parent, tagId });
  await db.insert(schema.syncTombstones).values({ userId, kind: 'note', id: own('gone'), reason: 'deleted' });
  await db
    .insert(schema.syncReceipts)
    .values({ userId, opId: own('op'), action: 'note.setColor', noteId, outcome: 'applied' });
  await db
    .insert(schema.fileAttachments)
    .values({ userId, noteId, noteTier: 'note', s3Key: own('object'), filename: 'a', size: 1, mimeType: 'text/plain' });

  const operationId = own('rotation');
  await db.insert(schema.encryptionRotations).values({
    id: operationId,
    userId,
    ownerSid: own('sid'),
    sourceGeneration: 0,
    targetGeneration: 1,
    profileId: 'profile',
    profileDigest: 'digest',
    beginDigest: 'digest',
    phase: 'committed',
    inventoryDigest: 'digest',
    itemCount: 1,
    sourceBytes: 1,
    fileBytes: 0,
    expiresAt,
  });
  await db
    .insert(schema.rotationItems)
    .values({ operationId, kind: 'secret', resourceId: noteId, sourceDigest: 'digest', replacement: cipher });
  await db
    .insert(schema.rotationCleanup)
    .values({ operationId, userId, objectKey: own('old-object'), notBefore: expiresAt });

  const exportId = own('export');
  await db
    .insert(schema.vaultExports)
    .values({ id: exportId, userId, generation: 0, selection, counts, entrySizes: {}, expiresAt });
  await db
    .insert(schema.vaultExportItems)
    .values({ exportId, kind: 'note', resourceId: noteId, sourceDigest: 'digest', bytes: 1, ordinal: 0 });

  await addImport(userId, own('import'), 'staging');
}

/** An import that has staged a tag: the archive's plaintext, held until the commit. */
async function addImport(userId: string, importId: string, phase: schema.VaultImportPhase) {
  await db.insert(schema.vaultImports).values({
    id: importId,
    userId,
    ownerSid: `${userId}-sid`,
    generation: 0,
    phase,
    manifestDigest: 'digest',
    manifest: { type: 'signote-vault-export' } as VaultExportManifest,
    profile: material,
    counts,
    stagedCounts: counts,
    attachmentBytes: 0,
    expiresAt: soon(),
  });
  await db.insert(schema.vaultImportItems).values({
    importId,
    kind: 'tag',
    resourceId: 'tag',
    payload: { sourceId: 'tag', normalizedName: 'divorce lawyer' },
    sourceDigest: 'digest',
    bytes: 1,
    ordinal: 0,
  });
}

/** Every row of the database, by table. */
async function contents(): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const table of tables) {
    const rows = await db.select().from(table);
    found[getTableName(table)] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return found;
}

describe('eraseAccount', () => {
  it('leaves nothing of the account in any table, except where the reason is known', async () => {
    await fillEveryTable(BYSTANDER);
    const others = await contents();
    await fillEveryTable(USER);
    const before = await contents();
    // A new table has to be filled above, or this test would say nothing about it.
    const unfilled = Object.keys(before).filter((name) => before[name].length <= others[name].length);
    expect(unfilled).toEqual([]);
    expect(Object.keys(KEPT).filter((name) => !(name in before))).toEqual([]);

    await eraseAccount(USER);

    // Delete the rows of a table named here in `eraseAccount`, or add it to KEPT.
    const after = await contents();
    const forgotten = Object.keys(after).filter((name) => !(name in KEPT) && after[name].length > others[name].length);
    expect(forgotten).toEqual([]);
    for (const [name, rows] of Object.entries(others)) expect(after[name]).toEqual(expect.arrayContaining(rows));
  });

  it('empties an import at once, and keeps what the sweep needs to delete its objects', async () => {
    const remove = jest.fn(async () => undefined);
    const service = createVaultImportService({ storage: { remove } as unknown as VaultImportObjectStore });
    const file = {
      kind: 'attachment' as const,
      payload: { sourceId: 'x', normalizedName: 'payslip.pdf' },
      sourceDigest: 'digest',
      checksum: 'a'.repeat(64),
      bytes: 1,
      ordinal: 1,
      grantExpiresAt: new Date(Date.now() - 1),
    };
    await db.insert(schema.users).values({ id: USER, displayName: 'Name' });
    await addImport(USER, 'unfinished', 'staging');
    await addImport(USER, 'committed', 'committed');
    await addImport(USER, 'no-objects', 'aborted');
    await db.insert(schema.vaultImportItems).values([
      { ...file, importId: 'unfinished', resourceId: 'verified', stageKey: 'unfinished/verified', fileVerified: true },
      { ...file, importId: 'unfinished', resourceId: 'uploading', stageKey: 'unfinished/uploading' },
      { ...file, importId: 'unfinished', resourceId: 'not-sent' },
      // The object of a live attachment: the row in `file_attachments` answers for it.
      { ...file, importId: 'committed', resourceId: 'live', stageKey: 'committed/live', fileVerified: true },
      { ...file, importId: 'committed', resourceId: 'unverified', stageKey: 'committed/unverified' },
    ]);

    await eraseAccount(USER);

    const items = await db.select().from(schema.vaultImportItems);
    expect(items.map((item) => item.stageKey).sort()).toEqual([
      'committed/unverified',
      'unfinished/uploading',
      'unfinished/verified',
    ]);
    expect(items.every((item) => item.payload === null)).toBe(true);
    const imports = await db.select().from(schema.vaultImports).orderBy(schema.vaultImports.id);
    expect(imports).toMatchObject([
      { id: 'committed', phase: 'committed', profile: null },
      { id: 'unfinished', phase: 'aborted', profile: null },
    ]);

    await db.update(schema.vaultImports).set({ expiresAt: new Date(Date.now() - 1) });
    await service.cleanup();
    expect(remove).toHaveBeenCalledTimes(3);
    expect(await db.select().from(schema.vaultImports)).toEqual([]);
  });
});

describe('erasing one kind of data', () => {
  it('leaves the tags, which every kind of note shares', async () => {
    await fillEveryTable(USER);
    await eraseNotes(USER);
    await eraseSecrets(USER);
    await eraseSeals(USER);
    await eraseOtp(USER);
    await eraseEncryptionProfile(USER);
    expect(await db.select().from(schema.tags).where(eq(schema.tags.userId, USER))).toHaveLength(1);
  });
});

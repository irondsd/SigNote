import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import { resolveFileKeyBinding } from '@/controllers/files';
import { sealTier } from '@/db/tiers';
import { isDuplicateKeyError } from '@/controllers/tags';
import type { Db } from '@/db/client';
import { sealNotes } from '@/db/schema';
import { resetTestDb, setupTestDb, teardownTestDb } from '@/test/db';

let db: Db;

beforeAll(async () => {
  db = await setupTestDb();
});

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await resetTestDb(db);
});

const userId = 'file-owner';
const wrapper = { alg: 'A256GCM' as const, iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'wrapped-note-key' };

describe('resolveFileKeyBinding', () => {
  it('defaults to the vault key with no Seal', () => {
    expect(resolveFileKeyBinding({ encrypted: true })).toEqual({ keyScope: 'vault', keyNoteId: null });
    expect(resolveFileKeyBinding({ encrypted: false, keyScope: '' })).toEqual({ keyScope: 'vault', keyNoteId: null });
  });

  it('accepts an encrypted Seal-keyed upload naming its Seal', () => {
    expect(resolveFileKeyBinding({ encrypted: true, keyScope: 'seal', keyNoteId: 'seal-1' })).toEqual({
      keyScope: 'seal',
      keyNoteId: 'seal-1',
    });
  });

  it.each([
    { encrypted: true, keyScope: 'vault', keyNoteId: 'seal-1' },
    { encrypted: true, keyScope: 'seal' },
    { encrypted: false, keyScope: 'seal', keyNoteId: 'seal-1' },
    { encrypted: true, keyScope: 'seal', keyNoteId: 'x'.repeat(65) },
    { encrypted: true, keyScope: 'secret', keyNoteId: 'seal-1' },
  ])('rejects %o', (input) => {
    expect(() => resolveFileKeyBinding(input)).toThrow('Invalid file key binding');
  });
});

describe('createSeal with a client-minted id', () => {
  it('stores the Seal under the given id, body and key in one write', async () => {
    const id = uuidv7();

    const seal = await sealTier.create(userId, {
      title: 'minted',
      encryptedBody: wrapper,
      wrappedNoteKey: wrapper,
      id,
    });

    expect(seal._id).toBe(id);
    const [row] = await db.select().from(sealNotes).where(eq(sealNotes.id, id));
    expect(row.wrappedNoteKey).toEqual(wrapper);
  });

  it('raises a duplicate-key error when the id is taken', async () => {
    const id = uuidv7();
    await sealTier.create(userId, { title: 'first', encryptedBody: null, wrappedNoteKey: null, id });

    const error = await sealTier
      .create(userId, { title: 'second', encryptedBody: null, wrappedNoteKey: null, id })
      .catch((e) => e);

    expect(isDuplicateKeyError(error)).toBe(true);
  });

  it('still assigns an id when none is given', async () => {
    const seal = await sealTier.create(userId, { title: 'server', encryptedBody: null, wrappedNoteKey: null });

    expect(seal._id).toEqual(expect.any(String));
  });
});

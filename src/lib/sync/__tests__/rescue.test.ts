/** @jest-environment jsdom */
import '@/test/idb';

import { loadStoredMaterial, saveStoredMaterial } from '@/lib/encryptionMaterialStore';
import { bindGenerationUser, observeGeneration, resetGenerationState } from '@/lib/encryptionGeneration';
import { reconcileToGeneration } from '@/lib/encryptionReconcile';
import { setActiveAccountId } from '@/lib/accountScope';
import {
  createKeyCheck,
  decryptSecretBody,
  deriveDeviceShare,
  generateSalt,
  getDefaultKdfParams,
  getEncVersion,
  importMEK,
  toBase64,
  xor32,
} from '@/lib/crypto';
import {
  addChange,
  clearMaterialAfterSignOut,
  discardChange,
  forgetChanges,
  oldKeysFor,
  pendingQueues,
} from '../client';
import { canReopen, followToSecrets, keepAsNewSecret, reopenChange } from '../rescue';
import { sealSecret } from '../sealed';
import type { NoteQueue, Row } from '../types';

/** The ways out for texts that cannot be sent as they are, on a device without a connection. */

jest.mock('@/lib/analytics', () => ({ capture: jest.fn() }));
jest.mock('@/lib/trpcClient', () => ({ trpcClient: {} }));
jest.mock('@/lib/connectivity', () => ({ isOnline: () => false, subscribeConnectivity: () => () => {} }));

const USER = 'u1';
const PASSPHRASE = 'correct-horse-battery-staple-42';

const newMek = () => importMEK(crypto.getRandomValues(new Uint8Array(32)));

/** A vault as the app makes one, so that a wrong passphrase really fails. */
async function vault() {
  const kdf = { ...getDefaultKdfParams(), iterations: 1000 };
  const salt = generateSalt();
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const mek = await importMEK(raw);
  const serverShare = toBase64(xor32(raw, await deriveDeviceShare(PASSPHRASE, salt, kdf)));
  return { mek, material: { version: getEncVersion(), salt, kdf, serverShare, keyCheck: await createKeyCheck(mek) } };
}

const only = (): NoteQueue => {
  expect(pendingQueues()).toHaveLength(1);
  return pendingQueues()[0];
};

const from = { contentRev: 3 };

beforeEach(() => {
  localStorage.clear();
  setActiveAccountId(USER);
  bindGenerationUser(USER);
  observeGeneration(USER, 0);
});
afterEach(async () => {
  await forgetChanges(USER);
  resetGenerationState();
});

it('refuses to store a readable Secret or Seal', async () => {
  for (const tier of ['secrets', 'seals'] as const) {
    const change = { kind: 'content' as const, text: { title: 't', content: 'readable' } };
    await expect(addChange({ tier, noteId: 'n', change, from })).rejects.toThrow('UNSEALED_TEXT');
  }
  expect(pendingQueues()).toEqual([]);
});

describe('after the keys were replaced on another device', () => {
  async function editThenKeyChange({ keepMaterial = true } = {}) {
    const { mek, material } = await vault();
    if (keepMaterial) await saveStoredMaterial(USER, material as never);
    const { generation, ...body } = await sealSecret(mek, 'written before');
    await addChange({
      tier: 'secrets',
      noteId: 'n',
      change: { kind: 'content', text: { title: 't', ...body } },
      from,
      generation,
    });
    observeGeneration(USER, 1);
    expect(await reconcileToGeneration({ userId: USER, generation: 1 })).toBe(true);
    // As sending would do it.
    await addChange({ tier: 'secrets', noteId: 'n', change: { kind: 'color', color: 'red' } });
    const queue = only();
    const op = queue.ops[0];
    expect(op).toMatchObject({ state: 'blocked', problem: { reason: 'outdated', generation: 0 } });
    return { queue, op };
  }

  it('the old passphrase opens the change, and nothing of the old keys stays', async () => {
    const { queue, op } = await editThenKeyChange();
    expect(await canReopen(queue, op)).toBe(true);
    const mek = await newMek();
    await expect(reopenChange(queue, op, { oldPassphrase: 'something else entirely', mek })).rejects.toThrow();
    expect(only().ops[0].state).toBe('blocked');

    await reopenChange(queue, op, { oldPassphrase: PASSPHRASE, mek });
    const [reopened] = only().ops;
    expect(reopened).toMatchObject({ id: op.id, state: 'queued', base: 3 });
    if (reopened.kind !== 'content') throw new Error('not an edit');
    expect(await decryptSecretBody(mek, reopened.text.encryptedBody!)).toBe('written before');
    expect(await oldKeysFor(USER, 0)).toBeUndefined();
  });

  it('the end of the session does not take what the passphrase needs, unless nothing is waiting', async () => {
    const { mek, material } = await vault();
    await saveStoredMaterial(USER, material as never);
    await saveStoredMaterial('someone else', material as never);
    const { generation, ...body } = await sealSecret(mek, 'written before');
    const change = { kind: 'content' as const, text: { title: 't', ...body } };
    await addChange({ tier: 'secrets', noteId: 'n', change, from, generation });

    await clearMaterialAfterSignOut();
    expect(await loadStoredMaterial(USER)).not.toBeNull();
    expect(await loadStoredMaterial('someone else')).toBeNull();

    await forgetChanges(USER);
    await clearMaterialAfterSignOut();
    expect(await loadStoredMaterial(USER)).toBeNull();
  });

  it('says so if this device never had what the passphrase needs, and lets it be discarded', async () => {
    const { queue, op } = await editThenKeyChange({ keepMaterial: false });
    expect(await canReopen(queue, op)).toBe(false);
    await discardChange(queue, op.id);
    expect(only().ops.map(({ kind }) => kind)).toEqual(['color']);
  });

  it('discarding the last such change removes the old keys', async () => {
    const { queue, op } = await editThenKeyChange();
    expect(await oldKeysFor(USER, 0)).toBeDefined();
    await discardChange(queue, op.id);
    expect(await oldKeysFor(USER, 0)).toBeUndefined();
  });
});

it('an edit follows its Note to the Secrets, encrypted', async () => {
  const change = { kind: 'content' as const, text: { title: 't', content: 'an edit' } };
  await addChange({ tier: 'notes', noteId: 'n', change, from });
  const queue = only();
  const mek = await newMek();
  await followToSecrets(queue, queue.ops[0], mek);
  const moved = only();
  expect(moved).toMatchObject({ tier: 'secrets', noteId: 'n', ops: [{ kind: 'content', base: 0 }] });
  expect(JSON.stringify(moved)).not.toContain('an edit');
});

it('an edit of a Secret that became a Seal can stay as a Secret of its own', async () => {
  const mek = await newMek();
  const { generation, ...body } = await sealSecret(mek, 'an edit');
  const note = { _id: 'n', title: 'old', color: 'blue', pattern: null, tags: ['x'], position: 5 } as unknown as Row;
  const change = { kind: 'content' as const, text: { title: 't', ...body } };
  await addChange({ tier: 'secrets', noteId: 'n', change, note, from, generation });
  const queue = only();
  await keepAsNewSecret(queue, queue.ops[0]);
  const { noteId, ops } = only();
  expect(noteId).not.toBe('n');
  expect(ops).toMatchObject([{ kind: 'create', note: { title: 't', color: 'blue', tags: ['x'], position: 5 } }]);
});

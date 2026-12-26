/** @jest-environment jsdom */
import '@/test/idb';

import { setActiveAccountId } from '@/lib/accountScope';
import { addFile, fetchFileBlob, moveFiles, NotHereError } from '@/lib/attachments';
import { importMEK, importSealKey, mintFirstSealKey } from '@/lib/crypto';
import { bindGenerationUser, observeGeneration, resetGenerationState } from '@/lib/encryptionGeneration';
import { extractFileIds } from '@/lib/fileIds';
import { files, forgetCopy } from '@/lib/sync/stores';

let online = true;
jest.mock('@/lib/connectivity', () => ({ isOnline: () => online, subscribeConnectivity: () => () => {} }));
jest.mock('@/lib/trpcClient', () => ({ trpcClient: {} }));

const USER = 'u1';
const newMek = () => importMEK(crypto.getRandomValues(new Uint8Array(32)));
const picture = (text: string) => ({ name: 'a.png', type: 'image/png', bytes: new TextEncoder().encode(text) });

/** What the upload route has stored, by id. */
const stored = new Map<string, FormData>();
let status = 201;
/** Instead of the route's own answer. */
let refusal: object | null = null;
const request = jest.fn(async (url: string, init?: RequestInit) => {
  if (init?.method === 'POST') {
    const form = init.body as FormData;
    if (status === 0) throw new TypeError('Failed to fetch');
    if (status < 300) stored.set(form.get('id') as string, form);
    return { ok: status < 300, status, json: async () => refusal ?? { fileId: form.get('id') } };
  }
  const form = stored.get(url.split('/').at(-1)!);
  if (!form) return { ok: false, status: 404, headers: new Headers() };
  const isEncrypted = form.get('encrypted') === 'true';
  const headers = new Headers({
    'Content-Type': isEncrypted ? 'application/octet-stream' : (form.get('file') as File).type,
    'Content-Disposition': `attachment; filename="a.png"`,
    'X-Signote-Encryption-Generation': '0',
    ...(isEncrypted && {
      'X-File-Encrypted': 'true',
      'X-Encryption-IV': form.get('encryptionIv') as string,
      'X-Original-MimeType': form.get('originalMimeType') as string,
      'X-File-Key-Scope': (form.get('keyScope') as string) ?? 'vault',
      ...(form.get('keyNoteId') ? { 'X-File-Key-Note': form.get('keyNoteId') as string } : {}),
    }),
  });
  return { ok: true, status: 200, headers, arrayBuffer: () => read(form.get('file') as File) };
});
/** jsdom's `Blob` has no `arrayBuffer`. */
const read = (blob: Blob) =>
  new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer).slice().buffer);
    reader.readAsArrayBuffer(blob);
  });
const textOf = async (blob: Blob) => new TextDecoder().decode(await read(blob));

beforeEach(() => {
  online = true;
  status = 201;
  refusal = null;
  stored.clear();
  request.mockClear();
  globalThis.fetch = request as never;
  setActiveAccountId(USER);
  bindGenerationUser(USER);
  observeGeneration(USER, 0);
});
afterEach(async () => {
  await files.clear(USER);
  resetGenerationState();
  localStorage.clear();
});

const downloads = () => request.mock.calls.filter(([, init]) => init?.method !== 'POST').length;

it('online, a file is sent at once and opened from here', async () => {
  const id = await addFile(picture('cat'));
  expect(stored.get(id)?.get('account')).toBe(USER);
  expect(await files.about(USER, id)).toMatchObject({ state: 'uploaded' });
  const blob = await fetchFileBlob(id, { mek: null });
  expect([await textOf(blob), blob.type]).toEqual(['cat', 'image/png']);
  expect(downloads()).toBe(0);
});

it('a file opened once can be opened offline, and one that was not says so', async () => {
  const mek = await newMek();
  const id = await addFile(picture('secret cat'), { mek });
  await files.clear(USER);
  expect(await textOf(await fetchFileBlob(id, { mek }))).toBe('secret cat');
  online = false;
  expect(await textOf(await fetchFileBlob(id, { mek }))).toBe('secret cat');
  expect(downloads()).toBe(1);
  await forgetCopy(USER);
  await expect(fetchFileBlob(id, { mek })).rejects.toBeInstanceOf(NotHereError);
});

it.each([
  ['offline', () => (online = false)],
  ['when the request is lost', () => (status = 0)],
  ['when somebody else answers, such as a login page', () => (refusal = { welcome: true })],
  ['when the server fails', () => ((status = 500), (refusal = { error: 'Upload failed' }))],
])('a file waits here: %s', async (_name, cut) => {
  const mek = await newMek();
  cut();
  const id = await addFile(picture('cat'), { mek });
  const kept = await files.get(USER, id);
  expect(kept?.file).toMatchObject({ state: 'unsent', filename: 'a.png', encryption: { generation: 0 } });
  expect(new TextDecoder().decode(kept!.bytes)).not.toContain('cat');
  expect(await textOf(await fetchFileBlob(id, { mek }))).toBe('cat');
});

it('a file the server refuses is not kept', async () => {
  status = 413;
  refusal = { error: 'Storage quota exceeded' };
  await expect(addFile(picture('cat'))).rejects.toThrow('Storage quota exceeded');
  expect(await files.any(USER)).toBe(false);
});

it('a cancelled upload is not kept', async () => {
  const controller = new AbortController();
  request.mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException('Aborted', 'AbortError');
  });
  await expect(addFile(picture('cat'), undefined, controller.signal)).rejects.toBeTruthy();
  expect(await files.any(USER)).toBe(false);
});

it('after a key change the file is fetched anew, not read with the wrong key', async () => {
  const mek = await newMek();
  const id = await addFile(picture('cat'), { mek });
  observeGeneration(USER, 1);
  await fetchFileBlob(id, { mek });
  expect(downloads()).toBe(1);
});

it('a Seal opens its own files only', async () => {
  const mek = await newMek();
  const noteKey = await importSealKey(mek, 'seal1', await mintFirstSealKey(mek, 'seal1'));
  const id = await addFile(picture('cat'), { sealId: 'seal1', noteKey });
  expect(stored.get(id)?.get('keyNoteId')).toBe('seal1');
  expect(await textOf(await fetchFileBlob(id, { mek, seal: { id: 'seal1', noteKey } }))).toBe('cat');
  await expect(fetchFileBlob(id, { mek, seal: { id: 'seal2', noteKey } })).rejects.toThrow('another seal');
});

it('a text can take its files along to other keys', async () => {
  online = false;
  const [oldMek, mek] = [await newMek(), await newMek()];
  const id = await addFile(picture('cat'), { mek: oldMek });
  const html = `<div data-file-id="${id}" fileid="${id}"></div><div data-file-id="unknown"></div>`;
  const moved = await moveFiles(html, { mek: oldMek }, { mek });
  const [next, other] = extractFileIds(moved);
  expect(next).not.toBe(id);
  expect(other).toBe('unknown');
  expect(await textOf(await fetchFileBlob(next, { mek }))).toBe('cat');

  const noteKey = await importSealKey(mek, 'seal1', await mintFirstSealKey(mek, 'seal1'));
  const sealed = await moveFiles(moved, { mek }, { sealId: 'seal1', noteKey });
  expect(sealed).toContain('data-key-note-id="seal1"');
  const [last] = extractFileIds(sealed);
  expect(await textOf(await fetchFileBlob(last, { mek, seal: { id: 'seal1', noteKey } }))).toBe('cat');
});

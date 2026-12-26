import fs from 'fs';
import path from 'path';
import { test, expect, type Page } from '@playwright/test';
import { seedEncryptedFile } from '../fixtures/seedEncryptedFile';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { seedSecrets } from '../fixtures/seedSecrets';
import { makeAccount } from '../utils/makeAccount';
import { NotesPage } from '../pages/NotesPage';
import { SecretsPage } from '../pages/SecretsPage';
import { SealsPage } from '../pages/SealsPage';
import { eq, inArray } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { fileAttachments, sealNotes, secretNotes, secretNoteVersions } from '../../src/db/schema';
import { testDb } from '../fixtures/db';
import { filesOnDevice } from '../utils/offline';
import { trpcMutate, trpcMutationOf } from '../utils/trpc';
import { clickModalButton, settleModal } from '../utils/settleModal';

const pdfPath = path.resolve(__dirname, '../fixtures/files/sample.pdf');
const pngPath = path.resolve(__dirname, '../fixtures/files/sample.png');
const pdfBuffer = fs.readFileSync(pdfPath);
const pngBuffer = fs.readFileSync(pngPath);

test.describe.configure({ mode: 'parallel' });

async function uploadFile(page: Page, buffer: Buffer, name: string, mimeType: string) {
  return page.request.post('/api/files', {
    multipart: { file: { name, mimeType, buffer } },
  });
}

// ─── Upload ─────────────────────────────────────────────────────────────────

test.describe('file upload', () => {
  test('upload a PDF file', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const res = await uploadFile(page, pdfBuffer, 'sample.pdf', 'application/pdf');
    expect(res.status()).toBe(201);

    const json = await res.json();
    expect(json.fileId).toBeTruthy();
    expect(json.filename).toBe('sample.pdf');
    expect(json.mimeType).toBe('application/pdf');
    expect(json.size).toBe(pdfBuffer.length);
  });

  test('upload a PNG image', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const res = await uploadFile(page, pngBuffer, 'sample.png', 'image/png');
    expect(res.status()).toBe(201);

    const json = await res.json();
    expect(json.fileId).toBeTruthy();
    expect(json.filename).toBe('sample.png');
    expect(json.mimeType).toBe('image/png');
    expect(json.size).toBe(pngBuffer.length);
  });

  test('reject file exceeding 5 MB', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const bigBuffer = Buffer.alloc(5 * 1024 * 1024 + 1);
    const res = await uploadFile(page, bigBuffer, 'big.pdf', 'application/pdf');
    expect(res.status()).toBe(413);
  });

  test('reject disallowed MIME type', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const res = await uploadFile(page, Buffer.from('test'), 'bad.exe', 'application/x-executable');
    expect(res.status()).toBe(415);
  });
});

// ─── Download ───────────────────────────────────────────────────────────────

test.describe('file download', () => {
  test('download uploaded file returns matching content', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const upload = await uploadFile(page, pdfBuffer, 'sample.pdf', 'application/pdf');
    const { fileId } = await upload.json();

    const res = await page.request.get(`/api/files/${fileId}`);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('application/pdf');
    expect(res.headers()['content-disposition']).toContain('sample.pdf');

    const body = await res.body();
    expect(body.equals(pdfBuffer)).toBe(true);
  });

  test('download non-existent file returns 404', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const fakeId = uuidv7();
    const res = await page.request.get(`/api/files/${fakeId}`);
    expect(res.status()).toBe(404);
  });
});

// ─── Delete ─────────────────────────────────────────────────────────────────

test.describe('file delete', () => {
  test('delete uploaded file returns success', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const upload = await uploadFile(page, pdfBuffer, 'sample.pdf', 'application/pdf');
    const { fileId } = await upload.json();

    const res = await page.request.delete(`/api/files/${fileId}`);
    expect(res.status()).toBe(200);

    const json = await res.json();
    expect(json.success).toBe(true);
  });

  test('deleted file returns 404 on subsequent GET', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const upload = await uploadFile(page, pngBuffer, 'sample.png', 'image/png');
    const { fileId } = await upload.json();

    await page.request.delete(`/api/files/${fileId}`);

    const res = await page.request.get(`/api/files/${fileId}`);
    expect(res.status()).toBe(404);
  });

  test('delete non-existent file returns 404', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    const fakeId = uuidv7();
    const res = await page.request.delete(`/api/files/${fakeId}`);
    expect(res.status()).toBe(404);
  });
});

// ─── Auth & Isolation ───────────────────────────────────────────────────────

test.describe('auth and isolation', () => {
  test('unauthenticated upload is rejected', async ({ page }) => {
    await page.goto('/');
    const res = await page.request.post('/api/files', {
      multipart: { file: { name: 'sample.pdf', mimeType: 'application/pdf', buffer: pdfBuffer } },
    });
    expect(res.status()).toBe(401);
  });

  test('user B cannot download user A file', async ({ page, browser }) => {
    const { account: accountA } = makeAccount();
    const notesPageA = new NotesPage(page);
    await notesPageA.signInDirectly(accountA.address);

    const upload = await uploadFile(page, pdfBuffer, 'secret.pdf', 'application/pdf');
    const { fileId } = await upload.json();

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    const notesPageB = new NotesPage(pageB);
    await notesPageB.signInDirectly();

    const res = await pageB.request.get(`/api/files/${fileId}`);
    expect(res.status()).toBe(404);

    await contextB.close();
  });
});

// ─── Encrypted file uploads ───────────────────────────────────────────────

async function waitForFileUpload(page: Page) {
  const res = await page.waitForResponse(
    (r) => r.url().includes('/api/files') && r.request().method() === 'POST' && r.status() === 201,
  );
  const json = await res.json();
  return json.fileId as string;
}

async function assertFileEncrypted(fileId: string) {
  const rows = await testDb().select().from(fileAttachments).where(eq(fileAttachments.id, fileId)).limit(1);
  expect(rows[0]).toBeTruthy();
  expect(rows[0].encrypted).toBe(true);
  expect(rows[0].encryptionIv).toBeTruthy();
  return rows[0];
}

async function openNewSecret(page: Page) {
  const secretsPage = new SecretsPage(page);
  await secretsPage.signInDirectly();
  await secretsPage.unlock();
  await page.getByRole('button', { name: 'New Secret' }).click();
  await expect(page.getByTestId('note-title-input')).toBeVisible();
  await page.getByTestId('note-title-input').fill(`Secret ${Date.now()}`);
}

async function openNewSeal(page: Page) {
  const sealsPage = new SealsPage(page);
  await sealsPage.signInDirectly();
  await sealsPage.unlock();
  await page.getByRole('button', { name: 'New Seal' }).click();
  await expect(page.getByTestId('note-title-input')).toBeVisible();
  await page.getByTestId('note-title-input').fill(`Seal ${Date.now()}`);
}

async function openFormatToolbar(page: Page) {
  await settleModal(page);
  await page.getByRole('button', { name: 'Formatting options' }).click();
  await expect(page.getByRole('button', { name: 'Attach file' })).toBeVisible();
  await settleModal(page);
}

async function uploadViaDropZone(page: Page, filePath: string) {
  await openFormatToolbar(page);
  await page.getByRole('button', { name: 'Attach file' }).click();
  const fileInput = page.locator('input[type="file"]');
  await expect(fileInput).toBeAttached();
  const uploadPromise = waitForFileUpload(page);
  await fileInput.setInputFiles(filePath);
  return uploadPromise;
}

async function uploadViaDrop(page: Page, filePath: string) {
  const editor = page.getByTestId('tiptap-editor');
  await editor.click();

  const buffer = fs.readFileSync(filePath);
  const fileName = path.basename(filePath);
  const mimeType = fileName.endsWith('.png') ? 'image/png' : 'application/pdf';

  const uploadPromise = waitForFileUpload(page);

  await editor.evaluate(
    (el, { data, name, mime }) => {
      const bytes = new Uint8Array(data);
      const file = new File([bytes], name, { type: mime });
      const dt = new DataTransfer();
      dt.items.add(file);
      const rect = el.getBoundingClientRect();
      const event = new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      });
      el.querySelector('.tiptap')?.dispatchEvent(event);
    },
    { data: Array.from(buffer), name: fileName, mime: mimeType },
  );

  return uploadPromise;
}

test.describe('encrypted file uploads', () => {
  test.describe.configure({ mode: 'parallel' });

  test('secret: file uploaded via drop zone is encrypted', async ({ page }) => {
    await openNewSecret(page);
    const fileId = await uploadViaDropZone(page, pngPath);
    const row = await assertFileEncrypted(fileId);
    expect(row).toMatchObject({ keyScope: 'vault', keyNoteId: null });
  });

  test('secret: file uploaded via direct drop is encrypted', async ({ page }) => {
    await openNewSecret(page);
    const fileId = await uploadViaDrop(page, pngPath);
    await assertFileEncrypted(fileId);
  });

  test('seal: file uploaded via drop zone is encrypted under the seal key', async ({ page }) => {
    await openNewSeal(page);
    const fileId = await uploadViaDropZone(page, pngPath);
    const row = await assertFileEncrypted(fileId);
    expect(row.keyScope).toBe('seal');
    expect(row.keyNoteId).toBeTruthy();
  });

  test('seal: a new seal is saved as the seal its attachment is keyed to, and the image opens', async ({ page }) => {
    await openNewSeal(page);
    const title = await page.getByTestId('note-title-input').inputValue();
    const fileId = await uploadViaDropZone(page, pngPath);
    const uploaded = await assertFileEncrypted(fileId);
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });

    const savePromise = page.waitForResponse(trpcMutationOf('seals.'));
    await page.getByTestId('save-seal-btn').click();
    await savePromise;

    await expect
      .poll(async () => {
        const [seal] = await testDb().select().from(sealNotes).where(eq(sealNotes.title, title));
        return seal?.wrappedNoteKey ? seal.id : null;
      })
      .toBe(uploaded.keyNoteId);
    await expect
      .poll(async () => (await testDb().select().from(fileAttachments).where(eq(fileAttachments.id, fileId)))[0])
      .toMatchObject({ noteId: uploaded.keyNoteId, noteTier: 'seal', keyScope: 'seal' });

    // Reopened from the saved row: the image decrypts under the stored Seal key.
    await new SealsPage(page).sealCard(title).click();
    await clickModalButton(page, 'decrypt-btn');
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });
  });

  test('seal: saving after a soft lock keeps the wrapped key used by its attachment', async ({ page }) => {
    await openNewSeal(page);
    const title = await page.getByTestId('note-title-input').inputValue();
    const fileId = await uploadViaDropZone(page, pngPath);
    const uploaded = await assertFileEncrypted(fileId);
    expect(uploaded).toMatchObject({ keyScope: 'seal' });

    const sealsPage = new SealsPage(page);
    await sealsPage.simulateTabHidden();

    const savePromise = page.waitForResponse(trpcMutationOf('seals.'));
    await page.getByTestId('save-seal-btn').click();
    await savePromise;

    await expect(page.getByPlaceholder('Your passphrase')).not.toBeVisible();
    await expect
      .poll(async () => {
        const [seal] = await testDb().select().from(sealNotes).where(eq(sealNotes.title, title));
        return seal?.wrappedNoteKey ? seal.id : null;
      })
      .toBe(uploaded.keyNoteId);
    await expect
      .poll(async () => (await testDb().select().from(fileAttachments).where(eq(fileAttachments.id, fileId)))[0])
      .toMatchObject({ noteId: uploaded.keyNoteId, noteTier: 'seal', keyScope: 'seal' });

    await sealsPage.sealCard(title).click();
    await clickModalButton(page, 'decrypt-btn');
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });
  });

  test('seal: file uploaded via direct drop is encrypted', async ({ page }) => {
    await openNewSeal(page);
    const fileId = await uploadViaDrop(page, pngPath);
    await assertFileEncrypted(fileId);
  });

  test('unused drop zone is stripped from saved content', async ({ page }) => {
    const title = `DropZone Strip ${Date.now()}`;
    await openNewSecret(page);
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Some text');
    await openFormatToolbar(page);
    await page.getByRole('button', { name: 'Attach file' }).click();
    await expect(page.getByText('Drop file here or click to browse')).toBeVisible();

    const postPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('save-secret-btn').click();
    await postPromise;

    const secretsPage = new SecretsPage(page);
    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('tiptap-editor')).toContainText('Some text', { timeout: 10000 });
    await expect(page.getByText('Drop file here or click to browse')).not.toBeVisible();
  });
});

// ─── Files follow the text ────────────────────────────────────────────────

test.describe('an attachment lasts as long as a note mentions it', () => {
  const fileRow = async (id: string) =>
    (await testDb().select().from(fileAttachments).where(eq(fileAttachments.id, id)))[0];
  const secretRow = async (title: string) =>
    (await testDb().select().from(secretNotes).where(eq(secretNotes.title, title)))[0];
  const versionRows = (noteId: string) =>
    testDb().select().from(secretNoteVersions).where(eq(secretNoteVersions.noteId, noteId));

  /** A saved Secret with one image in it. */
  async function saveSecretWithImage(page: Page) {
    await openNewSecret(page);
    const title = await page.getByTestId('note-title-input').inputValue();
    const fileId = await uploadViaDropZone(page, pngPath);
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });
    const saved = page.waitForResponse(trpcMutationOf('secrets.create'));
    await page.getByTestId('save-secret-btn').click();
    await saved;
    await expect.poll(async () => (await secretRow(title))?.fileIds).toEqual([fileId]);
    return { title, fileId };
  }

  test('secret: taking it out of the text lets go of it once no version has it', async ({ page }) => {
    const { title, fileId } = await saveSecretWithImage(page);
    const { id } = await secretRow(title);
    expect(await fileRow(fileId)).toMatchObject({ noteId: id, noteTier: 'secret', pendingUntil: null });

    await new SecretsPage(page).secretCard(title).click();
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });
    await clickModalButton(page, 'edit-btn');
    await settleModal(page);
    await page.locator('img[src^="blob:"]').hover();
    await page.getByTitle('Delete image').click();
    const saved = page.waitForResponse(trpcMutationOf('secrets.update'));
    await clickModalButton(page, 'save-btn');
    await saved;

    await expect.poll(async () => (await secretRow(title)).fileIds).toEqual([]);
    const versions = await versionRows(id);
    expect(versions.map((version) => version.fileIds)).toEqual([[fileId]]);
    expect((await fileRow(fileId)).deletedAt).toBeNull();

    const res = await trpcMutate(page.request, 'secrets.versions.delete', { id, versionId: versions[0].id });
    expect(res.status()).toBe(200);
    expect((await fileRow(fileId)).deletedAt).not.toBeNull();
  });

  test('secret: one saved before attachments were recorded reports them when opened', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const secretsPage = new SecretsPage(page);
    await new NotesPage(page).signInDirectly(account.address, { navigate: false });
    const [used, unused] = [
      await seedEncryptedFile(page.request, mekBytes, { filename: 'used.pdf' }),
      await seedEncryptedFile(page.request, mekBytes, { filename: 'unused.pdf' }),
    ].map((file) => file.fileId);
    const title = `From before ${Date.now()}`;
    const [{ id }] = await seedSecrets(account.address, mekBytes, [
      { title, content: `<p>body</p><div data-type="file-attachment" data-file-id="${used}"></div>` },
    ]);
    await testDb()
      .update(fileAttachments)
      .set({ noteId: id, noteTier: 'secret', pendingUntil: null })
      .where(inArray(fileAttachments.id, [used, unused]));
    expect((await secretRow(title)).fileIds).toBeNull();

    await secretsPage.goto();
    await secretsPage.unlock();
    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('tiptap-editor')).toContainText('body');

    await expect.poll(async () => (await secretRow(title)).fileIds).toEqual([used]);
    expect((await fileRow(used)).deletedAt).toBeNull();
    expect((await fileRow(unused)).deletedAt).not.toBeNull();
  });

  test('discarding a new note lets go of what was uploaded for it', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await page.getByRole('button', { name: 'New Note' }).click();
    await page.getByTestId('note-title-input').fill('Never saved');
    const fileId = await uploadViaDropZone(page, pngPath);
    await expect(page.locator('img[src^="blob:"]')).toBeVisible({ timeout: 10000 });
    expect(await fileRow(fileId)).toMatchObject({ uploading: false, deletedAt: null, noteId: null });

    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect.poll(async () => (await fileRow(fileId)).deletedAt).not.toBeNull();
    await expect.poll(() => filesOnDevice(page)).toEqual([]);
  });
});

import { test, expect, type Page } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { seedNotes } from '../fixtures/seedNotes';
import { seedSecrets } from '../fixtures/seedSecrets';
import { seedSeals } from '../fixtures/seedSeals';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { clickModalButton } from '../utils/settleModal';

test.describe.configure({ mode: 'parallel' });

const TEST_PASSPHRASE = 'correct-horse-battery-staple-42';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const noteCard = (page: Page, title: string) => page.getByTestId('note-card').filter({ hasText: title });
const secretCard = (page: Page, title: string) => page.getByTestId('secret-card').filter({ hasText: title });
const sealCard = (page: Page, title: string) => page.getByTestId('secret-card').filter({ hasText: title });

const setup = async (page: Page, startUrl = '/') => {
  const { account } = makeAccount();
  const token = await createTestSession(account.address);
  await injectSession(page, token);
  await page.goto(startUrl);
  return { account };
};

const setupEncrypted = async (page: Page, startUrl: string) => {
  const { account } = makeAccount();
  const { mekBytes } = await seedEncryptionProfile(account.address, TEST_PASSPHRASE);
  const token = await createTestSession(account.address);
  await injectSession(page, token);
  await page.goto(startUrl);
  return { account, mekBytes };
};

// PBKDF2 at 600k iterations is slow — 20s timeout on the lock button assertion
const unlock = async (page: Page) => {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByPlaceholder('Your passphrase')).toBeVisible();
  await page.getByPlaceholder('Your passphrase').fill(TEST_PASSPHRASE);
  await page.getByRole('button', { name: 'Unlock' }).last().click();
  await expect(page.getByRole('button', { name: 'Lock', exact: true })).toBeVisible({ timeout: 20000 });
};

// ─── Group 1: Create failure recovery ────────────────────────────────────────

/**
 * Creation is optimistic: the modal closes on click, before the server has
 * answered. A failure therefore cannot re-open it in place — it rolls the
 * placeholder back and leaves the typing in a draft, which the recovery toast
 * offers back under "Continue". These tests follow that route and end where the
 * old ones did: the same content, saved on retry.
 */
test.describe('create failure recovery', () => {
  test('note: failed POST offers the draft back and retry saves it', async ({ page }) => {
    await setup(page);

    const title = `Recovery Note ${Date.now()}`;
    const content = 'Note recovery body';

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(content);

    // Intercept the POST to return a server error
    await page.route('**/api/trpc/notes.create*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/notes.') && r.request().method() === 'POST',
    );
    await clickModalButton(page, 'save-note-btn');
    await failedPost;

    // The optimistic card is rolled back and the failure is reported…
    await expect(noteCard(page, title)).toHaveCount(0);
    await expect(page.getByText('Failed to create note')).toBeVisible();
    await expect(page.getByText('Any unsaved draft is available from Continue.')).toBeVisible();

    // …with the typing recoverable from the draft toast.
    await expect(page.getByText(`You have an unsaved note draft`)).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content);

    // Retry — let the real request through
    await page.unroute('**/api/trpc/notes.create*');
    const successPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/notes.') && r.request().method() === 'POST' && r.status() !== 500,
    );
    await clickModalButton(page, 'save-note-btn');
    await successPost;

    await expect(noteCard(page, title)).toBeVisible();
  });

  test('secret: failed POST offers the plaintext draft back and retry saves it', async ({ page }) => {
    await setupEncrypted(page, '/secrets');
    await unlock(page);

    const title = `Recovery Secret ${Date.now()}`;
    const content = 'Secret recovery body';

    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(content);

    await page.route('**/api/trpc/secrets.create*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/secrets.') && r.request().method() === 'POST',
    );
    await page.getByTestId('save-secret-btn').click();
    await failedPost;

    await expect(secretCard(page, title)).toHaveCount(0);
    await expect(page.getByText('Failed to create secret')).toBeVisible();
    await expect(page.getByText('Any unsaved draft is available from Continue.')).toBeVisible();

    // The draft is captured before encryption, so what comes back is the
    // original plaintext and not a ciphertext the reopened form can't show.
    await expect(page.getByText(`You have an unsaved secret draft`)).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content);

    await page.unroute('**/api/trpc/secrets.create*');
    const successPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/secrets.') && r.request().method() === 'POST' && r.status() !== 500,
    );
    await page.getByTestId('save-secret-btn').click();
    await successPost;

    await expect(secretCard(page, title)).toBeVisible();
  });

  test('seal: failed POST offers the plaintext draft back and retry saves it', async ({ page }) => {
    await setupEncrypted(page, '/seals');
    await unlock(page);

    const title = `Recovery Seal ${Date.now()}`;
    const content = 'Seal recovery body';

    await page.getByRole('button', { name: 'New Seal' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(content);

    // Intercepting the POST is sufficient — the 2-step mutationFn throws immediately
    // when apiCreateSeal returns non-ok, so the PATCH with encrypted body never runs
    await page.route('**/api/trpc/seals.create*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/seals.') && r.request().method() === 'POST',
    );
    await page.getByTestId('save-seal-btn').click();
    await failedPost;

    await expect(sealCard(page, title)).toHaveCount(0);
    await expect(page.getByText('Failed to create seal')).toBeVisible();
    await expect(page.getByText('Any unsaved draft is available from Continue.')).toBeVisible();

    await expect(page.getByText(`You have an unsaved seal draft`)).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content);

    await page.unroute('**/api/trpc/seals.create*');
    const successPost = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/seals.') && r.request().method() === 'POST' && r.status() !== 500,
    );
    await page.getByTestId('save-seal-btn').click();
    await successPost;

    await expect(sealCard(page, title)).toBeVisible();
  });
});

// ─── Group 2: Edit failure recovery ──────────────────────────────────────────

test.describe('edit failure recovery', () => {
  test('note: failed PATCH keeps NoteModal in edit mode with content intact', async ({ page }) => {
    const { account } = makeAccount();
    const originalTitle = `Edit Recovery Note ${Date.now()}`;
    await seedNotes(account.address, [{ title: originalTitle, content: '<p>Original content</p>' }]);

    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/');

    await noteCard(page, originalTitle).click();
    await clickModalButton(page, 'edit-btn');
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    const updatedTitle = `${originalTitle} Updated`;
    await page.getByTestId('note-title-input').fill(updatedTitle);

    await page.route('**/api/trpc/notes.update*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPatch = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/notes.') && r.request().method() === 'POST',
    );
    await clickModalButton(page, 'save-btn');
    await failedPatch;

    // save-btn still visible means we're back in edit mode
    await expect(page.getByTestId('save-btn')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(updatedTitle);
    await expect(page.getByText('Failed to save note')).toBeVisible();

    await page.unroute('**/api/trpc/notes.update*');
  });

  test('secret: failed PATCH keeps SecretNoteModal in edit mode with content intact', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, TEST_PASSPHRASE);
    const originalTitle = `Edit Recovery Secret ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title: originalTitle, content: 'Original secret content' }]);

    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/secrets');
    await unlock(page);

    await secretCard(page, originalTitle).click();
    await clickModalButton(page, 'edit-btn');
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    const updatedTitle = `${originalTitle} Updated`;
    await page.getByTestId('note-title-input').fill(updatedTitle);

    await page.route('**/api/trpc/secrets.update*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPatch = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/secrets.') && r.request().method() === 'POST',
    );
    await clickModalButton(page, 'save-btn');
    await failedPatch;

    await expect(page.getByTestId('save-btn')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(updatedTitle);
    await expect(page.getByText('Failed to save secret')).toBeVisible();

    await page.unroute('**/api/trpc/secrets.update*');
  });

  test('seal: failed PATCH keeps SealNoteModal in edit mode with content intact', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, TEST_PASSPHRASE);
    const originalTitle = `Edit Recovery Seal ${Date.now()}`;
    await seedSeals(account.address, mekBytes, [{ title: originalTitle, content: 'Original seal content' }]);

    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/seals');
    await unlock(page);

    await sealCard(page, originalTitle).click();
    // Seals require decryption before edit mode is available
    await clickModalButton(page, 'decrypt-btn');
    await expect(page.getByTestId('tiptap-editor')).toBeVisible({ timeout: 10000 });
    await clickModalButton(page, 'edit-btn');
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    const updatedTitle = `${originalTitle} Updated`;
    await page.getByTestId('note-title-input').fill(updatedTitle);

    await page.route('**/api/trpc/seals.update*', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' });
      } else {
        await route.continue();
      }
    });

    const failedPatch = page.waitForResponse(
      (r) => r.url().includes('/api/trpc/seals.') && r.request().method() === 'POST',
    );
    await clickModalButton(page, 'save-btn');
    await failedPatch;

    await expect(page.getByTestId('save-btn')).toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue(updatedTitle);
    await expect(page.getByText('Failed to save seal')).toBeVisible();

    await page.unroute('**/api/trpc/seals.update*');
  });
});

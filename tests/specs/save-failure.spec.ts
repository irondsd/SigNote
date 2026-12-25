import { test, expect, type Page } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { seedNotes } from '../fixtures/seedNotes';
import { seedSecrets } from '../fixtures/seedSecrets';
import { seedSeals } from '../fixtures/seedSeals';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { clickModalButton } from '../utils/settleModal';
import { trpcGet } from '../utils/trpc';
import { decryptSealHead, decryptSecretHead } from '../utils/vaultCrypto';

test.describe.configure({ mode: 'parallel' });

const TEST_PASSPHRASE = 'correct-horse-battery-staple-42';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const noteCard = (page: Page, title: string) => page.getByTestId('note-card').filter({ hasText: title });
/** Secrets and Seals share one card. */
const encryptedCard = (page: Page, title: string) => page.getByTestId('secret-card').filter({ hasText: title });

const setup = async (page: Page, startUrl = '/') => {
  const { account } = makeAccount();
  const token = await createTestSession(account.address);
  await injectSession(page, token);
  await page.goto(startUrl);
  return { account };
};

const setupEncrypted = async (page: Page, startUrl?: string) => {
  const { account } = makeAccount();
  const { mekBytes } = await seedEncryptionProfile(account.address, TEST_PASSPHRASE);
  const token = await createTestSession(account.address);
  await injectSession(page, token);
  if (startUrl) await page.goto(startUrl);
  return { account, mekBytes };
};

/** The app also tries again by itself, and may have been faster: then the button is gone. */
const tryNow = (page: Page) =>
  page
    .getByRole('button', { name: 'Try now' })
    .click({ timeout: 5_000 })
    .catch(() => undefined);

// PBKDF2 at 600k iterations is slow — 20s timeout on the lock button assertion
const unlock = async (page: Page) => {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByPlaceholder('Your passphrase')).toBeVisible();
  await page.getByPlaceholder('Your passphrase').fill(TEST_PASSPHRASE);
  await page.getByRole('button', { name: 'Unlock' }).last().click();
  await expect(page.getByRole('button', { name: 'Lock', exact: true })).toBeVisible({ timeout: 20000 });
};

// ─── Group 0: Notes keep what they could not send ────────────────────────────

/**
 * Notes are saved on the device and sent from there, so a failing server takes
 * nothing back: the card stays, says that it has not been sent, and goes out
 * when the server answers again.
 */
test.describe('a note the server failed to save', () => {
  const failWrites = async (page: Page) => {
    const url = /\/api\/trpc\/notes\.(create|update)/;
    await page.route(url, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' }),
    );
    return () => page.unroute(url);
  };
  const waiting = (page: Page, title: string) => noteCard(page, title).getByTestId('waiting-flag');
  const saved = async (page: Page) =>
    (await (await trpcGet(page.request, 'notes.list')).json()) as { title: string; content: string }[];

  test('a new note stays, survives a reload and is sent by Try now', async ({ page }) => {
    await setup(page);
    await page.getByTestId('new-note-btn').click();
    await page.getByTestId('note-title-input').fill('Kept note');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Kept body');
    const recover = await failWrites(page);
    await clickModalButton(page, 'save-note-btn');

    await expect(waiting(page, 'Kept note')).toBeVisible();
    await page.reload();
    await expect(waiting(page, 'Kept note')).toBeVisible();
    await expect(page.getByTestId('sync-banner')).toContainText('1 change not sent yet');
    // The note itself is the copy: there is no draft to recover on top of it.
    await expect(page.getByText('You have an unsaved note draft')).toBeHidden();
    expect(await saved(page)).toEqual([]);

    await recover();
    await tryNow(page);
    await expect(page.getByTestId('sync-banner')).toBeHidden();
    await expect(waiting(page, 'Kept note')).toBeHidden();
    expect(await saved(page)).toEqual([
      expect.objectContaining({ title: 'Kept note', content: expect.stringContaining('Kept body') }),
    ]);
  });

  test('an edit stays in the open note and is sent later', async ({ page }) => {
    const { account } = makeAccount();
    await seedNotes(account.address, [{ title: 'Before', content: '<p>Body</p>' }]);
    await injectSession(page, await createTestSession(account.address));
    await page.goto('/');

    await noteCard(page, 'Before').click();
    await clickModalButton(page, 'edit-btn');
    await page.getByTestId('note-title-input').fill('After');
    const recover = await failWrites(page);
    await clickModalButton(page, 'save-btn');

    await expect(page.getByTestId('save-btn')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(waiting(page, 'After')).toBeVisible();
    expect(await saved(page)).toEqual([expect.objectContaining({ title: 'Before' })]);

    await recover();
    await tryNow(page);
    await expect(waiting(page, 'After')).toBeHidden();
    expect(await saved(page)).toEqual([expect.objectContaining({ title: 'After' })]);
  });
});

// ─── Group 1: so do Secrets and Seals, as ciphertext ─────────────────────────

for (const tier of ['secret', 'seal'] as const) {
  const name = tier === 'secret' ? 'Secret' : 'Seal';
  const decryptHead = tier === 'secret' ? decryptSecretHead : decryptSealHead;

  test.describe(`a ${tier} the server failed to save`, () => {
    const failWrites = async (page: Page) => {
      const url = new RegExp(`/api/trpc/${tier}s\\.(create|update)`);
      await page.route(url, (route) =>
        route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' }),
      );
      return () => page.unroute(url);
    };
    const waiting = (page: Page, title: string) => encryptedCard(page, title).getByTestId('waiting-flag');
    const saved = async (page: Page) =>
      (await (await trpcGet(page.request, `${tier}s.list`)).json()) as { _id: string; title: string }[];
    const open = async (page: Page, title: string) => {
      await encryptedCard(page, title).click();
      if (tier === 'seal') await clickModalButton(page, 'decrypt-btn');
    };

    test('a new one stays, survives a reload and is sent by Try now', async ({ page }) => {
      const { mekBytes } = await setupEncrypted(page, `/${tier}s`);
      await unlock(page);
      await page.getByRole('button', { name: `New ${name}` }).click();
      await page.getByTestId('note-title-input').fill('Kept');
      await page.getByTestId('tiptap-editor').click();
      await page.keyboard.type('Kept body');
      const recover = await failWrites(page);
      await clickModalButton(page, tier === 'secret' ? 'save-secret-btn' : 'save-seal-btn');

      await expect(waiting(page, 'Kept')).toBeVisible();
      await page.reload();
      await expect(waiting(page, 'Kept')).toBeVisible();
      await expect(page.getByTestId('sync-banner')).toContainText('1 change not sent yet');
      await expect(page.getByText(`You have an unsaved ${tier} draft`)).toBeHidden();
      await open(page, 'Kept');
      await expect(page.getByTestId('tiptap-editor')).toContainText('Kept body');
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      expect(await saved(page)).toEqual([]);

      await recover();
      await tryNow(page);
      await expect(waiting(page, 'Kept')).toBeHidden();
      const [note, ...others] = await saved(page);
      expect(others).toEqual([]);
      expect(await decryptHead(note._id, mekBytes)).toContain('Kept body');
    });

    test('an edit stays in the open note and is sent later', async ({ page }) => {
      const { account, mekBytes } = await setupEncrypted(page);
      const seed = tier === 'secret' ? seedSecrets : seedSeals;
      await seed(account.address, mekBytes, [{ title: 'Before', content: '<p>Old body</p>' }]);
      await page.goto(`/${tier}s`);
      await unlock(page);

      await open(page, 'Before');
      await clickModalButton(page, 'edit-btn');
      await page.getByTestId('note-title-input').fill('After');
      await page.getByTestId('tiptap-editor').locator('[contenteditable=true]').fill('New body');
      const recover = await failWrites(page);
      await clickModalButton(page, 'save-btn');

      await expect(page.getByTestId('save-btn')).toHaveCount(0);
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(waiting(page, 'After')).toBeVisible();
      await open(page, 'After');
      await expect(page.getByTestId('tiptap-editor')).toContainText('New body');
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      expect(await saved(page)).toEqual([expect.objectContaining({ title: 'Before' })]);

      await recover();
      await tryNow(page);
      await expect(waiting(page, 'After')).toBeHidden();
      const [note] = await saved(page);
      expect(note.title).toBe('After');
      expect(await decryptHead(note._id, mekBytes)).toContain('New body');
    });
  });
}

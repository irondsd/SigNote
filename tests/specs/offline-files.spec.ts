/** Attachments without a connection: added to a note of any tier, and opened again. */
import path from 'path';
import { test, expect, type Browser, type Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import type { Address } from 'viem';

import { MAX_USER_STORAGE } from '../../src/config/fileConstants';
import { fileAttachments, secretNotes } from '../../src/db/schema';
import { testDb } from '../fixtures/db';
import { getOrCreateUserId } from '../fixtures/getOrCreateUserId';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { seedNotes } from '../fixtures/seedNotes';
import { SecretsPage } from '../pages/SecretsPage';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { makeAccount } from '../utils/makeAccount';
import { goOffline, goOnline, openWithServiceWorker, savedOnDevice, waitForOfflineCopy } from '../utils/offline';
import { setSecurityPreference } from '../utils/securityPreference';
import { clickModalButton, settleModal } from '../utils/settleModal';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow' });
test.setTimeout(120_000);

const pngPath = path.resolve(__dirname, '../fixtures/files/sample.png');

const TIERS = {
  note: { path: '/', card: 'note-card' },
  secret: { path: '/secrets', card: 'secret-card' },
  seal: { path: '/seals', card: 'secret-card' },
} as const;
type Tier = keyof typeof TIERS;

const cardOf = (page: Page, tier: Tier, title: string) => page.getByTestId(TIERS[tier].card).filter({ hasText: title });
const image = (page: Page) => page.locator('img[src^="blob:"]');
const isPicture = (page: Page) => image(page).evaluate((img: HTMLImageElement) => img.decode().then(() => true));

/** A device that may unlock without a network and has everything there is. */
async function setup(page: Page, tier: Tier) {
  const { account } = makeAccount();
  const { address } = account;
  await seedEncryptionProfile(address, SecretsPage.PASSPHRASE);
  await seedNotes(address, [{ title: 'First note', content: '<p>body</p>' }]);
  await injectSession(page, await createTestSession(address));
  await openWithServiceWorker(page, '/profile');
  if (tier !== 'note') await setSecurityPreference(page, 'pref-cache-server-share', true);
  await page.goto(TIERS[tier].path);
  await waitForOfflineCopy(page, 'First note');
  if (tier !== 'note') await new SecretsPage(page).unlock();
  return address;
}

async function writeWithImage(page: Page, tier: Tier, title: string) {
  await page
    .getByRole('button', { name: `New ${tier}`, exact: false })
    .first()
    .click();
  await page.getByTestId('note-title-input').fill(title);
  await settleModal(page);
  await page.getByRole('button', { name: 'Formatting options' }).click();
  await settleModal(page);
  await page.getByRole('button', { name: 'Attach file' }).click();
  await page.locator('input[type="file"]').setInputFiles(pngPath);
  await expect(image(page)).toBeVisible();
  await clickModalButton(page, `save-${tier}-btn`);
  await expect(cardOf(page, tier, title)).toBeVisible();
}

async function open(page: Page, tier: Tier, title: string) {
  await cardOf(page, tier, title).click();
  if (tier === 'seal') await clickModalButton(page, 'decrypt-btn');
}

async function onAnotherDevice(browser: Browser, address: Address, tier: Tier, work: (page: Page) => Promise<void>) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await injectSession(page, await createTestSession(address));
  await page.goto(TIERS[tier].path);
  if (tier !== 'note') await new SecretsPage(page).unlock();
  await work(page);
  await context.close();
}

const filesOf = async (address: Address) =>
  testDb()
    .select()
    .from(fileAttachments)
    .where(eq(fileAttachments.userId, await getOrCreateUserId(address)));

for (const tier of ['note', 'secret', 'seal'] as const) {
  test(`an image added to a new ${tier} offline outlives a reload and reaches other devices`, async ({
    page,
    context,
    browser,
  }) => {
    const address = await setup(page, tier);
    await goOffline(context);
    await writeWithImage(page, tier, 'With a picture');
    await savedOnDevice(page);
    // The vault stays open: this is still the same tab.
    await page.reload();
    await open(page, tier, 'With a picture');
    await expect(image(page)).toBeVisible();
    expect(await isPicture(page)).toBe(true);
    expect(await filesOf(address)).toEqual([]);

    await goOnline(context);
    await expect.poll(async () => (await filesOf(address))[0]?.noteTier, { timeout: 30_000 }).toBe(tier);
    const [file, ...others] = await filesOf(address);
    expect(others).toEqual([]);
    expect(file).toMatchObject({ uploading: false, pendingUntil: null, encrypted: tier !== 'note' });

    await onAnotherDevice(browser, address, tier, async (other) => {
      await open(other, tier, 'With a picture');
      await expect(image(other)).toBeVisible();
      expect(await isPicture(other)).toBe(true);
    });
  });
}

test('an attachment opened before opens offline, another one says that it is not here', async ({
  page,
  context,
  browser,
}) => {
  const address = await setup(page, 'note');
  await onAnotherDevice(browser, address, 'note', async (other) => {
    await writeWithImage(other, 'note', 'Opened');
    await writeWithImage(other, 'note', 'Never looked at');
    await expect.poll(async () => (await filesOf(address)).filter(({ noteId }) => noteId).length).toBe(2);
  });
  await page.reload();
  await open(page, 'note', 'Opened');
  await expect(image(page)).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await waitForOfflineCopy(page, 'Never looked at');

  await goOffline(context);
  await page.reload();
  await open(page, 'note', 'Opened');
  await expect(image(page)).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await open(page, 'note', 'Never looked at');
  await expect(page.getByText('Not on this device')).toBeVisible();
});

test('a full account holds the note back, says why, and takes it once there is room', async ({ page, context }) => {
  const address = await setup(page, 'secret');
  await goOffline(context);
  await writeWithImage(page, 'secret', 'One too many');
  const userId = await getOrCreateUserId(address);
  const filler = {
    userId,
    filename: 'big',
    size: MAX_USER_STORAGE,
    mimeType: 'image/png',
    s3Key: `uploads/${userId}/x`,
  };
  await testDb()
    .insert(fileAttachments)
    .values({ ...filler, id: 'filler', pendingUntil: new Date(Date.now() + 3_600_000) });

  await goOnline(context);
  await expect(page.getByText('A change could not be saved to your account')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Review' }).first().click();
  await expect(page.getByTestId('blocked-change')).toContainText('Your storage is full');
  const saved = () => testDb().select().from(secretNotes).where(eq(secretNotes.userId, userId));
  expect(await saved()).toEqual([]);

  await testDb().delete(fileAttachments).where(eq(fileAttachments.id, 'filler'));
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(async () => (await saved()).length).toBe(1);
  expect((await filesOf(address)).map(({ noteTier }) => noteTier)).toEqual(['secret']);
});

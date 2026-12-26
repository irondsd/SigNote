/** Changing Secrets and Seals without a connection: what leaves the editor is ciphertext, and stays readable. */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';

import { getOrCreateUserId } from '../fixtures/getOrCreateUserId';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { seedSeals } from '../fixtures/seedSeals';
import { seedSecrets } from '../fixtures/seedSecrets';
import { RotationPage } from '../pages/RotationPage';
import { SecretsPage } from '../pages/SecretsPage';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { makeAccount } from '../utils/makeAccount';
import { goOffline, goOnline, openWithServiceWorker, savedOnDevice, waitForOfflineCopy } from '../utils/offline';
import { setSecurityPreference } from '../utils/securityPreference';
import { clickModalButton } from '../utils/settleModal';
import { trpcGet, trpcPost } from '../utils/trpc';
import {
  decryptSealHead,
  decryptSealVersion,
  decryptSecretHead,
  decryptSecretVersion,
  mekFromPassphrase,
} from '../utils/vaultCrypto';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow' });
test.setTimeout(120_000);

const card = (page: Page, title: string) => page.getByTestId('secret-card').filter({ hasText: title });
const editorOf = (page: Page) => page.getByTestId('tiptap-editor');
const goTo = (page: Page, path: string) => page.locator(`a[href="${path}"]:visible`).first().click();

/** A device that may unlock without a network, with a Secret and a Seal on it. */
async function setup(page: Page) {
  const { account } = makeAccount();
  const { address } = account;
  const { mekBytes } = await seedEncryptionProfile(address, SecretsPage.PASSPHRASE);
  const [secret] = await seedSecrets(address, mekBytes, [{ title: 'Bank', content: '<p>old secret</p>' }]);
  const [seal] = await seedSeals(address, mekBytes, [{ title: 'Will', content: '<p>old seal</p>' }]);
  await injectSession(page, await createTestSession(address));
  await openWithServiceWorker(page, '/profile');
  await setSecurityPreference(page, 'pref-cache-server-share', true);
  await page.goto('/seals');
  await expect(card(page, 'Will')).toBeVisible();
  await page.goto('/secrets');
  await expect(card(page, 'Bank')).toBeVisible();
  await waitForOfflineCopy(page, 'Will');
  await waitForOfflineCopy(page, 'Bank');
  await new SecretsPage(page).unlock();
  return { address, mekBytes, secret, seal };
}

const edit = async (page: Page, title: string, body: string) => {
  await card(page, title).click();
  await clickModalButton(page, 'edit-btn');
  await editorOf(page).locator('[contenteditable=true]').fill(body);
  await clickModalButton(page, 'save-btn');
  await expect(page.getByTestId('save-btn')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByTestId('note-modal')).toHaveCount(0);
};

const allSent = async (page: Page) => {
  await expect(page.getByTestId('sync-banner')).toBeHidden({ timeout: 20_000 });
  await expect(page.getByTestId(/^(saving|waiting|attention)-flag$/)).toHaveCount(0, { timeout: 20_000 });
};

const listed = async (page: Page, tier: 'secrets' | 'seals') =>
  (await (await trpcGet(page.request, `${tier}.list`)).json()) as { _id: string; title: string }[];

test('write and edit offline, close the app, unlock it again, and send everything', async ({ page, context }) => {
  const { mekBytes, secret } = await setup(page);
  await goOffline(context);

  await page.getByRole('button', { name: 'New Secret', exact: true }).click();
  await page.getByTestId('note-title-input').fill('Offline secret');
  await editorOf(page).locator('[contenteditable=true]').fill('first draft');
  await clickModalButton(page, 'save-secret-btn');
  await edit(page, 'Offline secret', 'second thoughts');
  await edit(page, 'Bank', 'new secret');

  await goTo(page, '/seals');
  await page.getByRole('button', { name: 'New Seal', exact: true }).click();
  await page.getByTestId('note-title-input').fill('Offline seal');
  await editorOf(page).locator('[contenteditable=true]').fill('sealed on a train');
  await clickModalButton(page, 'save-seal-btn');
  await expect(card(page, 'Offline seal').getByTestId('waiting-flag')).toBeVisible();
  await savedOnDevice(page);
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto('/seals');
  await expect(card(reopened, 'Offline seal')).toBeVisible();
  await new SecretsPage(reopened).unlock();
  await card(reopened, 'Offline seal').click();
  await clickModalButton(reopened, 'decrypt-btn');
  await expect(editorOf(reopened)).toContainText('sealed on a train');
  await reopened.getByRole('button', { name: 'Close', exact: true }).click();

  await goOnline(context);
  await allSent(reopened);
  await expect
    .poll(async () => (await listed(reopened, 'secrets')).map(({ title }) => title))
    .toEqual(['Offline secret', 'Bank']);
  const [created] = await listed(reopened, 'secrets');
  const [seal] = await listed(reopened, 'seals');
  expect(seal.title).toBe('Offline seal');
  expect(await decryptSecretHead(created._id, mekBytes)).toContain('second thoughts');
  expect(await decryptSecretHead(secret.id, mekBytes)).toContain('new secret');
  expect(await decryptSealHead(seal._id, mekBytes)).toContain('sealed on a train');
});

for (const tier of ['secret', 'seal'] as const) {
  test(`going back to an earlier version of a ${tier}, and undoing that`, async ({ page, context }) => {
    const world = await setup(page);
    const { title, id, before } = {
      secret: { title: 'Bank', id: world.secret.id, before: 'old secret' },
      seal: { title: 'Will', id: world.seal.id, before: 'old seal' },
    }[tier];
    if (tier === 'seal') await goTo(page, '/seals');
    await goOffline(context);

    await card(page, title).click();
    if (tier === 'seal') await clickModalButton(page, 'decrypt-btn');
    await expect(editorOf(page)).toContainText(before);
    await clickModalButton(page, 'edit-btn');
    await editorOf(page).locator('[contenteditable=true]').fill('written offline');
    await clickModalButton(page, 'save-btn');
    await expect(page.getByTestId('save-btn')).toHaveCount(0);

    await clickModalButton(page, 'more-actions-btn');
    await page.getByTestId('version-history-item').click();
    await expect(page.getByTestId('version-row')).toHaveCount(2);
    await page.getByTestId('version-row').last().click();
    await expect(page.getByTestId('version-content')).toContainText(before);
    await page.getByTestId('version-restore-btn').click();
    await expect(page.getByTestId('version-row')).toHaveCount(3);
    await expect(page.getByTestId('version-content')).toContainText(before);
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByTestId('version-content')).toContainText('written offline');
    await page.getByTestId('version-history-close').click();
    await expect(editorOf(page)).toContainText('written offline');
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    await goOnline(context);
    await allSent(page);
    const { decryptHead, decryptVersion } = {
      secret: { decryptHead: decryptSecretHead, decryptVersion: decryptSecretVersion },
      seal: {
        decryptHead: decryptSealHead,
        decryptVersion: (version: string, mek: Uint8Array) => decryptSealVersion(id, version, mek),
      },
    }[tier];
    await expect.poll(() => decryptHead(id, world.mekBytes)).toContain('written offline');
    const history = await (await trpcGet(page.request, `${tier}s.versions.list`, { id })).json();
    const bodies = history.map(({ _id }: { _id: string }) => decryptVersion(_id, world.mekBytes));
    expect(await Promise.all(bodies)).toEqual([
      expect.stringContaining(before),
      expect.stringContaining('written offline'),
      expect.stringContaining(before),
    ]);
  });
}

test('a Seal is deleted offline while the vault is locked', async ({ page, context }) => {
  await setup(page);
  await new SecretsPage(page).lock();
  await goTo(page, '/seals');
  await expect(card(page, 'Will')).toBeVisible();
  await goOffline(context);
  await card(page, 'Will').click();
  await clickModalButton(page, 'delete-btn');
  await expect(card(page, 'Will')).toHaveCount(0);
  await goOnline(context);
  await expect.poll(() => listed(page, 'seals')).toEqual([]);
});

/** Another device of the account. */
const elsewhere = async (context: BrowserContext, address: `0x${string}`): Promise<Page> => {
  const other = await context.browser()!.newContext();
  const page = await other.newPage();
  await injectSession(page, await createTestSession(address));
  return page;
};

test('an edit made before the keys were replaced elsewhere is opened with the old passphrase', async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  const { address, secret } = await setup(page);
  await goOffline(context);
  await edit(page, 'Bank', 'written with the old keys');

  const other = await elsewhere(context, address);
  const rotation = new RotationPage(other);
  await rotation.goto();
  await rotation.runUntilActivation();
  await rotation.activate();
  await other.context().close();

  // The key change ended this device's session, so it has to sign in again.
  await goOnline(context);
  await expect(page.getByTestId('sign-in-button').first()).toBeVisible({ timeout: 30_000 });
  await injectSession(page, await createTestSession(address));
  await page.goto('/secrets');
  const banner = page.getByTestId('sync-banner');
  await expect(banner).toContainText('1 change needs your attention', { timeout: 30_000 });
  await banner.getByRole('button', { name: 'Review' }).click();
  const change = page.getByTestId('blocked-change');
  await expect(change).toContainText('Bank');
  await expect(change).not.toContainText('written with');
  await change.getByRole('button', { name: 'Open with the old passphrase' }).click();
  await change.getByLabel('Passphrase before the key change', { exact: true }).fill(RotationPage.PASSPHRASE);
  await change.getByLabel('Passphrase now', { exact: true }).fill(RotationPage.NEW_PASSPHRASE);
  await change.getByRole('button', { name: 'Encrypt and send' }).click();
  await expect(change).toHaveCount(0, { timeout: 30_000 });
  await page.getByTestId('changes-dialog').getByRole('button', { name: 'Close' }).click();
  await allSent(page);

  const mek = await mekFromPassphrase(await getOrCreateUserId(address), RotationPage.NEW_PASSPHRASE);
  expect(await decryptSecretHead(secret.id, mek)).toContain('written with the old keys');
});

test('a Secret edited on two devices keeps both texts', async ({ page, context }) => {
  const { secret, mekBytes } = await setup(page);
  await goOffline(context);
  // What the other device wrote, encrypted under the same key by way of another account's Secret.
  const phone = '<p>from the phone</p>';
  const [{ encryptedBody }] = await seedSecrets(makeAccount().account.address, mekBytes, [{ content: phone }]);
  const sent = await trpcPost(page.request, 'secrets.update', { id: secret.id, encryptedBody });
  expect(sent.ok()).toBe(true);
  await edit(page, 'Bank', 'from the laptop');
  await goOnline(context);
  await expect(page.getByText('“Bank” was also edited on another device')).toBeVisible({ timeout: 20_000 });
  expect(await decryptSecretHead(secret.id, mekBytes)).toContain('from the laptop');
  const versions = await (await trpcGet(page.request, 'secrets.versions.list', { id: secret.id })).json();
  const texts = await Promise.all(versions.map(({ _id }: { _id: string }) => decryptSecretVersion(_id, mekBytes)));
  expect(texts.join()).toContain('from the phone');
});

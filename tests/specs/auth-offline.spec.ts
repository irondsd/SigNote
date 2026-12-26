/**
 * Changing the Authenticator without a connection. The rules are covered by the
 * unit tests of `src/lib/otp`; this is the app doing it.
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';

import { seedOtpRecords, type SeedOtp } from '../fixtures/seedOtpRecords';
import { AuthenticatorPage } from '../pages/AuthenticatorPage';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { failRequests, goOffline, goOnline, loseAnswers, openWithServiceWorker } from '../utils/offline';
import { trpcGet, trpcMutationOf } from '../utils/trpc';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow', viewport: { width: 1200, height: 900 } });

type WireRecord = { color: string | null; deletedAt: string | null };

const live = async (page: Page) => {
  const { records } = (await (await trpcGet(page.request, 'otp.list')).json()) as { records: WireRecord[] };
  return records.filter(({ deletedAt }) => !deletedAt);
};

/** An enrolled device whose app opens offline. */
async function setup(page: Page, seeds: SeedOtp[]) {
  const authPage = new AuthenticatorPage(page);
  const { address, mekBytes } = await authPage.signInDirectly();
  await seedOtpRecords(address, mekBytes, seeds);
  await openWithServiceWorker(page, '/auth');
  await authPage.enroll();
  return { authPage, address };
}

const disconnect = async (page: Page, context: BrowserContext) => {
  await goOffline(context);
  await expect(page.getByText(/Offline\. Codes keep working/)).toBeVisible();
};

const add = async (page: Page, service: string, account = 'me@example.com') => {
  await page.getByTestId('auth-new').click();
  await page.getByRole('tab', { name: 'By hand' }).click();
  await page.getByLabel('Service').fill(service);
  await page.getByLabel('Account').fill(account);
  await page.getByLabel('Setup key').fill('jbsw y3dp ehpk 3pxp');
  await page.getByRole('button', { name: 'Add credential' }).click();
  await expect(page.getByRole('button', { name: 'Add credential' })).toHaveCount(0);
};

const rename = async (page: Page, from: string, to: string) => {
  await new AuthenticatorPage(page).openMenu(from);
  await page.getByRole('button', { name: 'Edit issuer & account' }).click();
  await page.getByLabel('Service').fill(to);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByLabel('Service')).toHaveCount(0);
};

const remove = async (page: Page, issuer: string) => {
  await new AuthenticatorPage(page).openMenu(issuer);
  await page.getByRole('button', { name: /The seed is unrecoverable/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect(new AuthenticatorPage(page).card(issuer)).toHaveCount(0);
};

const allSent = async (page: Page) => {
  await expect(page.getByTestId('sync-banner')).toBeHidden({ timeout: 20_000 });
  await expect(page.getByTestId(/^(saving|waiting|attention)-flag$/)).toHaveCount(0, { timeout: 20_000 });
};

test('adding, changing and deleting credentials offline lasts through a restart and is sent afterwards', async ({
  page,
  context,
}) => {
  const { authPage } = await setup(page, [{ issuer: 'Alpha' }, { issuer: 'Bravo' }, { issuer: 'Charlie' }]);
  await disconnect(page, context);

  await add(page, 'Delta');
  await rename(page, 'Alpha', 'Alpha Prime');
  await authPage.openStylePane('Bravo');
  await page.getByRole('button', { name: 'Teal', exact: true }).click();
  await authPage.closeMenu();
  await remove(page, 'Charlie');
  await expect(authPage.card('Delta').getByTestId('waiting-flag')).toBeVisible();

  await page.reload();
  await expect.poll(() => authPage.order()).toEqual(['Delta', 'Alpha Prime', 'Bravo']);
  await expect(authPage.card('Delta').getByTestId('auth-code')).toHaveText(/^\d{3}\s*\d{3}$/);
  expect(await live(page)).toHaveLength(3);

  await goOnline(context);
  await allSent(page);
  const records = await live(page);
  expect(records).toHaveLength(3);
  expect(records.filter(({ color }) => color === 'teal')).toHaveLength(1);
  await expect.poll(() => authPage.order()).toEqual(['Delta', 'Alpha Prime', 'Bravo']);
});

test('what was changed offline is also sent from another page', async ({ page, context }) => {
  await setup(page, [{ issuer: 'Alpha' }]);
  await disconnect(page, context);
  await add(page, 'Delta');

  await page.goto('/');
  await expect(page.getByTestId('sync-banner')).toContainText('1 change waiting');
  await goOnline(context);
  await expect.poll(async () => (await live(page)).length, { timeout: 20_000 }).toBe(2);
  await expect(page.getByTestId('sync-banner')).toBeHidden();
});

test('a new credential is there once, even if the answer to it was lost', async ({ page }) => {
  const { authPage } = await setup(page, [{ issuer: 'Alpha' }]);
  const heal = await loseAnswers(page, '**/api/trpc/otp.create**');
  await add(page, 'Delta');
  await expect.poll(async () => (await live(page)).length).toBe(2);
  await heal();

  await page.reload();
  await allSent(page);
  await expect(authPage.cards).toHaveCount(2);
  expect(await live(page)).toHaveLength(2);
});

test('a credential changed on two devices is kept both ways', async ({ page, context, browser }) => {
  const { authPage, address } = await setup(page, [{ issuer: 'Alpha' }]);
  await disconnect(page, context);
  await rename(page, 'Alpha', 'Changed here');

  const otherContext = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const other = await otherContext.newPage();
  await injectSession(other, await createTestSession(address));
  await other.goto('/auth');
  await new AuthenticatorPage(other).enroll();
  await rename(other, 'Alpha', 'Changed there');
  await expect(other.getByTestId(/^(saving|waiting|attention)-flag$/)).toHaveCount(0);

  await goOnline(context);
  await expect(page.getByText(/was also changed or deleted on another device/)).toBeVisible({ timeout: 20_000 });
  await allSent(page);
  await expect(authPage.card('Changed here')).toBeVisible();
  await expect(authPage.card('Changed there')).toBeVisible();

  await other.reload();
  await expect(new AuthenticatorPage(other).cards).toHaveCount(2);
  await otherContext.close();
});

test('signing out can send what is waiting first', async ({ page }) => {
  await setup(page, [{ issuer: 'Alpha' }]);
  const restore = await failRequests(page, '**/api/trpc/otp.create**');
  await add(page, 'Delta');
  await page.getByTestId('sign-out-button').first().click();
  const dialog = page.getByTestId('sign-out-dialog');
  await expect(dialog).toContainText('1 change not saved to your account yet');
  expect(await live(page)).toHaveLength(1);

  await restore();
  const sent = page.waitForResponse(trpcMutationOf('otp.create'));
  await dialog.getByRole('button', { name: 'Send and sign out' }).click();
  expect((await sent).ok()).toBe(true);
  await expect(page.getByTestId('sign-in-button').first()).toBeVisible();
});

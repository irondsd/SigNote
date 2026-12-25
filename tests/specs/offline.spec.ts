/**
 * What works without a connection, and what must not go wrong when it drops.
 * `plans/offline.md` describes where this is heading.
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { clickModalButton } from '../utils/settleModal';
import {
  goOffline,
  goOnline,
  loseAnswers,
  loseRequests,
  offlineCopyHolds,
  openWithServiceWorker,
  waitForOfflineCopy,
} from '../utils/offline';
import { seedNotes, type SeedNote } from '../fixtures/seedNotes';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { seedSecrets } from '../fixtures/seedSecrets';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow' });

const SESSION_URL = '**/api/auth/session';
const PASSPHRASE = 'correct-horse-battery-staple-42';

const card = (page: Page, title: string) => page.getByTestId('note-card').filter({ hasText: title });
const banner = (page: Page) => page.getByText("You're offline", { exact: true });
const notAvailable = (page: Page) => page.getByTestId('not-available');

/** Signed in, with notes, on a home page that is ready to lose its connection. */
const setup = async (
  page: Page,
  notes: SeedNote[] = [{ title: 'First note', content: '<p>First body</p>' }],
  visible = notes[0].title!,
) => {
  const { account } = makeAccount();
  const seeded = await seedNotes(account.address, notes);
  await injectSession(page, await createTestSession(account.address));
  await openWithServiceWorker(page);
  await expect(card(page, visible)).toBeVisible();
  await waitForOfflineCopy(page, visible);
  return { address: account.address, seeded };
};

test.describe('opening the app offline', () => {
  test('the home page reloads with its notes and says it is offline', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);
    await page.reload();

    await expect(card(page, 'First note')).toBeVisible();
    await expect(banner(page)).toBeVisible();

    // Coming back must not reload the page: that would lock an open vault and
    // drop whatever was being typed.
    await page.getByTestId('new-note-btn').click();
    await page.getByTestId('note-title-input').fill('Half typed');
    await goOnline(context);
    await expect(banner(page)).toBeHidden({ timeout: 15_000 });
    await expect(page.getByTestId('note-title-input')).toHaveValue('Half typed');
  });

  test('every page opens, visited before or not', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);

    const pages: [path: string, sign: ReturnType<Page['getByText']>][] = [
      ['/archive', page.getByRole('heading', { name: 'Archived Notes' })],
      ['/secrets', page.getByRole('heading', { name: 'Secrets' })],
      ['/secrets/archive', page.getByRole('heading', { name: 'Archived Secrets' })],
      ['/seals', page.getByRole('heading', { name: 'Seals' })],
      ['/auth', page.getByRole('heading', { name: 'Auth', exact: true })],
      ['/search', page.getByRole('heading', { name: 'Search' })],
      ['/tags', page.getByRole('heading', { name: 'Tags' })],
      ['/profile', page.getByTestId('manage-tags-btn')],
      ['/sessions', notAvailable(page)],
      ['/change-passphrase', page.getByRole('heading', { name: 'Change passphrase' })],
    ];
    for (const [path, sign] of pages) {
      await page.goto(path);
      await expect(sign, path).toBeVisible();
    }
  });

  test('a link to a note opens the note', async ({ page, context }) => {
    const { seeded } = await setup(page);
    await goOffline(context);
    await page.goto(`/?id=${seeded[0]._id}`);
    await expect(page.getByTestId('note-modal')).toContainText('First body');
  });
});

test.describe('what is not on this device', () => {
  test('the archive is "not downloaded", not empty, and arrives with the connection', async ({ page, context }) => {
    await setup(page, [{ title: 'First note' }, { title: 'Archived one', archived: true }]);
    await goOffline(context);

    await page.getByRole('link', { name: 'Archive' }).click();
    await expect(page.getByRole('heading', { name: 'Not downloaded yet' })).toBeVisible();
    await expect(page.getByText('Your archive is empty')).toBeHidden();

    await goOnline(context);
    await expect(card(page, 'Archived one')).toBeVisible({ timeout: 15_000 });
    await expect(notAvailable(page)).toBeHidden();
  });

  test('an archive that really is empty still says so', async ({ page, context }) => {
    await setup(page);
    await page.goto('/archive');
    await expect(page.getByText('Your archive is empty')).toBeVisible();
    // The end of that list's key, which marks its answer as stored.
    await waitForOfflineCopy(page, '"archived",""]');

    await goOffline(context);
    await page.reload();
    await expect(page.getByText('Your archive is empty')).toBeVisible();
  });

  test('Secrets does not offer to set up encryption that may exist', async ({ page, context }) => {
    const { address } = await setup(page);
    const { mekBytes } = await seedEncryptionProfile(address, PASSPHRASE);
    await seedSecrets(address, mekBytes, [{ title: 'Kept secret', content: 'hush' }]);
    await goOffline(context);

    await page.goto('/secrets');
    await expect(notAvailable(page)).toBeVisible();
    await expect(page.getByText(/set up/i)).toBeHidden();

    await goOnline(context);
    await expect(page.getByTestId('secret-card').filter({ hasText: 'Kept secret' })).toBeVisible({ timeout: 15_000 });
  });

  test('search does not claim there is nothing', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);

    await page.goto('/search?q=first');
    await expect(page.getByRole('heading', { name: "Can't search right now" })).toBeVisible();
    await expect(page.getByText('No results found')).toBeHidden();

    await goOnline(context);
    await expect(card(page, 'First note')).toBeVisible({ timeout: 15_000 });
  });

  test('a longer list says that the rest is still to come', async ({ page, context }) => {
    await setup(
      page,
      Array.from({ length: 45 }, (_, i) => ({ title: `Note ${i + 1} of many` })),
      'Note 45 of many',
    );
    await goOffline(context);
    await page.reload();
    await expect(page.getByText(/You have more notes/)).toBeVisible();
  });
});

test.describe('a session that cannot be checked', () => {
  const failSession = (context: BrowserContext, status: number) =>
    context.route(SESSION_URL, (route) => route.fulfill({ status, contentType: 'application/json', body: '{}' }));

  test('a failing server does not sign out or delete anything', async ({ page, context }) => {
    await setup(page);
    await failSession(context, 500);
    await page.reload();

    await expect(card(page, 'First note')).toBeVisible();
    expect(await offlineCopyHolds(page, 'First note')).toBe(true);
  });

  test('with no stored session either, the data survives and comes back', async ({ page, context }) => {
    await setup(page);
    await page.evaluate(() => caches.delete('auth-session'));
    await failSession(context, 500);
    await page.reload();

    await expect(page.getByTestId('sign-in-button').first()).toBeVisible();
    expect(await offlineCopyHolds(page, 'First note')).toBe(true);

    // No reload: the app keeps asking.
    await context.unroute(SESSION_URL);
    await expect(card(page, 'First note')).toBeVisible({ timeout: 15_000 });
  });

  test('a session that is really over still takes the data with it', async ({ page, context }) => {
    await setup(page);
    await context.clearCookies();
    await page.reload();

    await expect(page.getByTestId('sign-in-button').first()).toBeVisible();
    await expect.poll(() => offlineCopyHolds(page, 'First note')).toBe(false);
  });
});

test('a network that leads nowhere counts as offline', async ({ page }) => {
  await setup(page);
  // The browser still reports a connection, as it does on dead Wi-Fi.
  const restore = await loseRequests(page, '**/api/**');
  await page.reload();
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  await expect(banner(page)).toBeVisible({ timeout: 15_000 });
  await expect(card(page, 'First note')).toBeVisible();

  await restore();
  await expect(banner(page)).toBeHidden({ timeout: 15_000 });
});

test.describe('a note that could not be saved is kept as a draft', () => {
  const CREATE_URL = '**/api/trpc/notes.create*';
  const cases: [name: string, cut: (page: Page, context: BrowserContext) => Promise<unknown>][] = [
    ['offline', (_, context) => goOffline(context)],
    ['when the request is lost', (page) => loseRequests(page, CREATE_URL)],
    ['when only the answer is lost', (page) => loseAnswers(page, CREATE_URL)],
  ];
  for (const [name, cut] of cases) {
    test(name, async ({ page, context }) => {
      await setup(page);
      await page.getByTestId('new-note-btn').click();
      await page.getByTestId('note-title-input').fill('Typed on a train');
      await page.getByTestId('tiptap-editor').click();
      await page.keyboard.type('Not to be lost');
      await cut(page, context);
      await clickModalButton(page, 'save-note-btn');

      await page.getByRole('button', { name: 'Continue' }).click();
      await expect(page.getByTestId('note-title-input')).toHaveValue('Typed on a train');
      await expect(page.getByTestId('tiptap-editor')).toContainText('Not to be lost');
    });
  }
});

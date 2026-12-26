/**
 * Opening and reading the app without a connection. Changing things is in
 * `offline-changes.spec.ts`.
 * `plans/offline.md` describes where this is heading.
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import {
  card,
  goOffline,
  goOnline,
  loseRequests,
  offlineBanner as banner,
  offlineCopyHolds,
  setupOnline as setup,
  waitForOfflineCopy,
} from '../utils/offline';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import type { SeedNote } from '../fixtures/seedNotes';
import { seedSecrets } from '../fixtures/seedSecrets';
import { seedTags } from '../fixtures/seedTags';
import { testDb } from '../fixtures/db';
import { noteTags } from '../../src/db/schema';
import { trpcPost } from '../utils/trpc';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow' });

const SESSION_URL = '**/api/auth/session';
const PASSPHRASE = 'correct-horse-battery-staple-42';

const notAvailable = (page: Page) => page.getByTestId('not-available');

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

  test('so does the desktop app', async ({ page, context }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'signoteDesktop', {
        value: Object.freeze({
          isDesktop: true,
          platform: 'linux',
          appVersion: '0.0.0-test',
          startBrowserLogin: async () => undefined,
          onAuthCallback: () => () => undefined,
        }),
      });
    });
    await setup(page);
    await goOffline(context);
    await page.reload();
    await expect(card(page, 'First note')).toBeVisible();
    await expect(banner(page)).toBeVisible();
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

test.describe('without having looked at it before', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({ title: `Note ${i + 1} of many` }));

  test('the archive, a tag, the end of a long list, a search and Secrets open offline', async ({ page, context }) => {
    await setup(
      page,
      [{ title: 'Archived one', archived: true }, { title: 'Recipe', content: '<p>Two cups of flour</p>' }, ...many],
      'Note 45 of many',
      async (seeded, address) => {
        const { mekBytes } = await seedEncryptionProfile(address, PASSPHRASE);
        await seedSecrets(address, mekBytes, [{ title: 'Kept secret', content: 'hush' }]);
        const [tag] = await seedTags(address, [{ name: 'cooking' }]);
        const recipe = seeded.find(({ title }) => title === 'Recipe')!;
        await testDb()
          .insert(noteTags)
          .values({ userId: recipe.userId, noteId: recipe.id, tagId: tag.id, sortOrder: 0 });
      },
    );
    await expect.poll(() => offlineCopyHolds(page, 'encryption-profile')).toBe(true);
    await goOffline(context);
    await page.reload();

    await expect(card(page, 'Note 45 of many')).toBeVisible();
    await expect(card(page, 'Recipe')).toHaveCount(0);
    await expect(async () => {
      await page.mouse.wheel(0, 5_000);
      await expect(card(page, 'Recipe')).toBeVisible({ timeout: 500 });
    }).toPass();

    await page.goto('/archive');
    await expect(card(page, 'Archived one')).toBeVisible();

    await page.goto('/search?q=flour');
    await expect(card(page, 'Recipe')).toBeVisible();
    await expect(card(page, 'Note 1 of many')).toHaveCount(0);
    await page.goto('/search?q=nothing-like-this');
    await expect(page.getByText('No results found')).toBeVisible();

    await page.goto('/secrets');
    await expect(page.getByTestId('secret-card').filter({ hasText: 'Kept secret' })).toBeVisible();

    await page.goto('/tags');
    await page.locator('a[href^="/search?tag="]').click();
    await expect(card(page, 'Recipe')).toBeVisible();
    await expect(card(page, 'Note 1 of many')).toHaveCount(0);
  });

  test('an empty archive says so', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);
    await page.goto('/archive');
    await expect(page.getByText('Your archive is empty')).toBeVisible();
  });
});

test('a note deleted on another device is gone here too', async ({ page, context }) => {
  const { seeded } = await setup(page, [{ title: 'First note' }, { title: 'Deleted elsewhere' }]);
  await trpcPost(page.request, 'notes.delete', { id: seeded[1]._id });
  // Coming back to the app is what makes it look.
  await page.reload();
  await expect.poll(() => offlineCopyHolds(page, 'Deleted elsewhere')).toBe(false);
  await goOffline(context);
  await page.reload();
  await expect(card(page, 'First note')).toBeVisible();
  await expect(card(page, 'Deleted elsewhere')).toHaveCount(0);
});

test('a device can keep only recent notes', async ({ page, context }) => {
  const longAgo = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000);
  await setup(page, [{ title: 'First note' }, { title: 'Old one', updatedAt: longAgo }]);
  expect(await offlineCopyHolds(page, 'Old one')).toBe(true);
  await page.goto('/profile');
  await page.getByTestId('pref-recent-only').click();
  await expect.poll(() => offlineCopyHolds(page, 'Old one')).toBe(false);
  expect(await offlineCopyHolds(page, 'First note')).toBe(true);

  // Online nothing changes.
  await page.goto('/');
  await expect(card(page, 'Old one')).toBeVisible();
  await goOffline(context);
  await page.reload();
  await expect(card(page, 'First note')).toBeVisible();
  await expect(card(page, 'Old one')).toHaveCount(0);
  await page.goto('/search?q=old');
  await expect(notAvailable(page)).toContainText('Not all of your notes are here');

  await goOnline(context);
  await page.goto('/profile');
  await page.getByTestId('pref-recent-only').click();
  await waitForOfflineCopy(page, 'Old one');
});

test.describe('what is not on this device', () => {
  /** Signed in, but the copy for offline use never arrives. */
  const setupWithoutCopy = async (page: Page, seeds: SeedNote[], visible?: string) => {
    await loseRequests(page, '**/api/trpc/sync.pull**');
    return setup(page, seeds, visible, undefined, { waitForCopy: false });
  };

  test('the archive is "not downloaded", not empty, and arrives with the connection', async ({ page, context }) => {
    await setupWithoutCopy(page, [{ title: 'First note' }, { title: 'Archived one', archived: true }]);
    await goOffline(context);

    await page.getByRole('link', { name: 'Archive' }).click();
    await expect(page.getByRole('heading', { name: 'Not downloaded yet' })).toBeVisible();
    await expect(page.getByText('Your archive is empty')).toBeHidden();

    await goOnline(context);
    await expect(card(page, 'Archived one')).toBeVisible({ timeout: 15_000 });
    await expect(notAvailable(page)).toBeHidden();
  });

  test('Secrets does not offer to set up encryption that may exist', async ({ page, context }) => {
    const restore = await loseRequests(page, '**/api/trpc/*encryption.profile*');
    const { address } = await setup(page);
    const { mekBytes } = await seedEncryptionProfile(address, PASSPHRASE);
    await seedSecrets(address, mekBytes, [{ title: 'Kept secret', content: 'hush' }]);
    await goOffline(context);

    await page.goto('/secrets');
    await expect(notAvailable(page)).toBeVisible();
    await expect(page.getByText(/set up/i)).toBeHidden();

    await restore();
    await goOnline(context);
    await expect(page.getByTestId('secret-card').filter({ hasText: 'Kept secret' })).toBeVisible({ timeout: 15_000 });
  });

  test('search does not claim there is nothing', async ({ page, context }) => {
    await setupWithoutCopy(page, [{ title: 'First note' }]);
    await goOffline(context);

    await page.goto('/search?q=first');
    await expect(page.getByRole('heading', { name: 'Not found on this device' })).toBeVisible();
    await expect(page.getByText('No results found')).toBeHidden();

    await goOnline(context);
    await expect(card(page, 'First note')).toBeVisible({ timeout: 15_000 });
  });

  test('a longer list says that the rest is still to come', async ({ page, context }) => {
    const seeds = Array.from({ length: 45 }, (_, i) => ({ title: `Note ${i + 1} of many` }));
    await setupWithoutCopy(page, seeds, 'Note 45 of many');
    await goOffline(context);
    await expect(async () => {
      await page.mouse.wheel(0, 5_000);
      await expect(page.getByText(/You have more notes/)).toBeVisible({ timeout: 500 });
    }).toPass();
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

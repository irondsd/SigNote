/**
 * Changing Notes without a connection, and what happens when it returns. The
 * rules are covered by the unit tests of `src/lib/sync`; this is the app doing it.
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { notes } from '../../src/db/schema';
import { testDb } from '../fixtures/db';
import { getOrCreateUserId } from '../fixtures/getOrCreateUserId';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import {
  card,
  failRequests,
  goOffline,
  goOnline,
  loseAnswers,
  loseRequests,
  offlineBanner,
  setupOnline as setup,
} from '../utils/offline';
import { clickModalButton } from '../utils/settleModal';
import { trpcGet, trpcPost } from '../utils/trpc';

test.describe.configure({ mode: 'parallel' });
test.use({ serviceWorkers: 'allow' });

type Saved = { _id: string; title: string; content: string };

/** What the server has. */
const saved = async (page: Page) => (await (await trpcGet(page.request, 'notes.list')).json()) as Saved[];

const writeNote = async (page: Page, title: string, body: string) => {
  await page.getByTestId('new-note-btn').click();
  await page.getByTestId('note-title-input').fill(title);
  await page.getByTestId('tiptap-editor').click();
  await page.keyboard.type(body);
};

/** Opens a note, replaces its body and saves. The note stays open. */
const editNote = async (page: Page, title: string, body: string) => {
  await card(page, title).click();
  await clickModalButton(page, 'edit-btn');
  await page.getByTestId('tiptap-editor').locator('[contenteditable=true]').fill(body);
  await clickModalButton(page, 'save-btn');
  await expect(page.getByTestId('save-btn')).toHaveCount(0);
};

const closeNote = async (page: Page) => {
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByTestId('note-modal')).toHaveCount(0);
};

const allSent = async (page: Page) => {
  await expect(page.getByTestId('sync-banner')).toBeHidden({ timeout: 20_000 });
  await expect(page.getByTestId(/^(saving|waiting|attention)-flag$/)).toHaveCount(0, { timeout: 20_000 });
};

test.describe('changing Notes without a connection', () => {
  const CREATE_URL = '**/api/trpc/notes.create*';
  type Restore = () => Promise<void>;
  const cases: [name: string, cut: (page: Page, context: BrowserContext) => Promise<Restore>][] = [
    [
      'offline',
      async (_, context) => {
        await goOffline(context);
        return () => goOnline(context);
      },
    ],
    ['when the request is lost', (page) => loseRequests(page, CREATE_URL)],
    ['when only the answer is lost', (page) => loseAnswers(page, CREATE_URL)],
  ];
  for (const [name, cut] of cases) {
    test(`a new note is kept and sent once: ${name}`, async ({ page, context }) => {
      await setup(page);
      await writeNote(page, 'Typed on a train', 'Not to be lost');
      const restore = await cut(page, context);
      await clickModalButton(page, 'save-note-btn');

      await expect(card(page, 'Typed on a train')).toContainText('Not to be lost');
      await expect(card(page, 'Typed on a train').getByTestId('waiting-flag')).toBeVisible();
      await expect(page.getByText('You have an unsaved note draft')).toBeHidden();

      await restore();
      // Stands in for the wait between two attempts.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await allSent(page);
      await page.reload();
      await expect(card(page, 'Typed on a train')).toHaveCount(1);
      expect((await saved(page)).map(({ title }) => title)).toEqual(['Typed on a train', 'First note']);
    });
  }

  test('a day offline: write, edit and delete, close the app, come back', async ({ page, context }) => {
    await setup(page, [
      { title: 'To edit', content: '<p>Old body</p>' },
      { title: 'To delete', content: '<p>Going</p>' },
    ]);
    await goOffline(context);

    await writeNote(page, 'Offline note', 'first draft');
    await clickModalButton(page, 'save-note-btn');
    await editNote(page, 'Offline note', 'second thoughts');
    await closeNote(page);
    await editNote(page, 'To edit', 'New body');
    await closeNote(page);
    await card(page, 'To delete').click();
    await clickModalButton(page, 'delete-btn');
    await expect(card(page, 'To delete')).toBeHidden();
    await page.close();

    const reopened = await context.newPage();
    await reopened.goto('/');
    await expect(card(reopened, 'Offline note')).toContainText('second thoughts');
    await expect(card(reopened, 'To edit')).toContainText('New body');
    await expect(card(reopened, 'To delete')).toBeHidden();
    await expect(reopened.getByTestId('sync-banner')).toContainText('changes waiting');

    await goOnline(context);
    await allSent(reopened);
    // A deletion on its way shows nowhere, so ask the server.
    await expect
      .poll(async () => (await saved(reopened)).map(({ title }) => title))
      .toEqual(['Offline note', 'To edit']);
    const kept = await saved(reopened);
    expect(kept[0].content).toContain('second thoughts');
    expect(kept[1].content).toContain('New body');
  });

  test('a second tab shows what the first one wrote', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);
    const other = await context.newPage();
    await other.goto('/');
    await expect(card(other, 'First note')).toBeVisible();

    await writeNote(page, 'From the first tab', 'hello');
    await clickModalButton(page, 'save-note-btn');
    await expect(card(other, 'From the first tab')).toBeVisible();
  });
});

test.describe('a note changed on two devices', () => {
  test('the later text stays, the other is in the history, and the user hears of it', async ({ page, context }) => {
    const { seeded } = await setup(page);
    await goOffline(context);
    await trpcPost(page.request, 'notes.update', { id: seeded[0]._id, content: '<p>From the phone</p>' });
    await editNote(page, 'First note', 'From the laptop');
    await closeNote(page);

    await goOnline(context);
    await expect(page.getByText('“First note” was also edited on another device')).toBeVisible({ timeout: 20_000 });
    await expect(card(page, 'First note')).toContainText('From the laptop');
    await page.getByRole('button', { name: 'Compare' }).click();
    await expect(page.getByTestId('version-sidebar')).toBeVisible();

    const versions = await (await trpcGet(page.request, 'notes.versions.list', { id: seeded[0]._id })).json();
    expect(versions.map(({ content }: Saved) => content)).toContain('<p>From the phone</p>');
  });

  test('a note edited elsewhere is not deleted', async ({ page, context }) => {
    const { seeded } = await setup(page);
    await goOffline(context);
    await card(page, 'First note').click();
    await clickModalButton(page, 'delete-btn');
    await expect(card(page, 'First note')).toBeHidden();
    await trpcPost(page.request, 'notes.update', { id: seeded[0]._id, content: '<p>Still needed</p>' });

    await goOnline(context);
    await expect(page.getByText('“First note” was not deleted')).toBeVisible({ timeout: 20_000 });
    await expect(card(page, 'First note')).toContainText('Still needed');
  });

  test('an edit brings back a note deleted elsewhere', async ({ page, context }) => {
    const { seeded } = await setup(page);
    await goOffline(context);
    await trpcPost(page.request, 'notes.delete', { id: seeded[0]._id });
    await editNote(page, 'First note', 'I still want this');
    await closeNote(page);

    await goOnline(context);
    await allSent(page);
    await expect(card(page, 'First note')).toContainText('I still want this');
    expect((await saved(page)).map(({ title }) => title)).toEqual(['First note']);
  });

  test('the text of a note that is gone for good can be saved as a new one', async ({ page, context }) => {
    const { seeded } = await setup(page);
    await goOffline(context);
    // Without a trace, as after the account's data was erased.
    await testDb().delete(notes).where(eq(notes.id, seeded[0]._id));
    await editNote(page, 'First note', 'The only copy');
    await closeNote(page);

    await goOnline(context);
    await expect(page.getByTestId('sync-banner')).toContainText('1 change needs your attention', { timeout: 20_000 });
    await page.getByTestId('sync-banner').getByRole('button', { name: 'Review' }).click();
    await expect(page.getByTestId('blocked-change')).toContainText('The only copy');
    await page.getByRole('button', { name: 'Save it again' }).click();
    await expect(page.getByTestId('blocked-change')).toHaveCount(0);
    await page.getByTestId('changes-dialog').getByRole('button', { name: 'Close' }).click();

    await allSent(page);
    await expect(card(page, 'First note')).toHaveCount(1);
    expect(await saved(page)).toEqual([
      expect.objectContaining({ title: 'First note', content: expect.stringContaining('The only copy') }),
    ]);
  });
});

test.describe('signing out', () => {
  const signOutButton = (page: Page) => page.getByTestId('sign-out-button').first();

  test('is refused offline and leaves everything in place', async ({ page, context }) => {
    await setup(page);
    await goOffline(context);
    await expect(offlineBanner(page)).toBeVisible();
    await signOutButton(page).click();
    await expect(page.getByText('Signing out needs a connection')).toBeVisible();
    await expect(card(page, 'First note')).toBeVisible();
  });

  test('with unsent changes asks first, and can send them', async ({ page }) => {
    const { address } = await setup(page);
    const restore = await failRequests(page, '**/api/trpc/notes.update*');
    await editNote(page, 'First note', 'Unsent edit');
    await closeNote(page);
    await expect(card(page, 'First note').getByTestId('waiting-flag')).toBeVisible();

    await signOutButton(page).click();
    const dialog = page.getByTestId('sign-out-dialog');
    await expect(dialog).toContainText('1 change not saved to your account yet');
    await dialog.getByRole('button', { name: 'Send and sign out' }).click();
    await expect(dialog).toContainText('Sending did not work');

    await restore();
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('sign-in-button').first()).toBeVisible();
    const [row] = await testDb()
      .select()
      .from(notes)
      .where(eq(notes.userId, await getOrCreateUserId(address)));
    expect(row.content).toContain('Unsent edit');
  });

  test('can drop unsent changes, which do not come back', async ({ page }) => {
    const { address } = await setup(page);
    const restore = await failRequests(page, '**/api/trpc/notes.update*');
    await editNote(page, 'First note', 'Unsent edit');
    await closeNote(page);
    await signOutButton(page).click();
    await page.getByTestId('sign-out-dialog').getByRole('button', { name: 'Discard and sign out' }).click();
    await expect(page.getByTestId('sign-in-button').first()).toBeVisible();

    await restore();
    await injectSession(page, await createTestSession(address));
    await page.goto('/');
    await expect(card(page, 'First note')).toContainText('First body');
    await expect(page.getByTestId('sync-banner')).toBeHidden();
  });
});

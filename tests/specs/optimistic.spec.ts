import { test, expect, type Page } from '@playwright/test';
import { SecretsPage } from '../pages/SecretsPage';
import { SealsPage } from '../pages/SealsPage';
import { clickModalButton, settleModal } from '../utils/settleModal';

const drafts = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key === 'sn_draft' || key.startsWith('sn_draft:'))
      .map((key) => JSON.parse(localStorage.getItem(key)!)),
  );

/** Holds the requests of a procedure back until released. */
async function holdWrite(page: Page, procedure: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/trpc/${procedure}*`, async (route) => {
    if (route.request().method() === 'POST') await gate;
    await route.continue();
  });
  return release;
}

/** Whether a text can be read anywhere in what the app keeps on the device. */
const isReadable = (page: Page, text: string) =>
  page.evaluate(async (needle) => {
    if (JSON.stringify({ ...localStorage, ...sessionStorage }).includes(needle)) return true;
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    for (const { name } of await indexedDB.databases()) {
      const db = await read(indexedDB.open(name!));
      for (const store of db.objectStoreNames) {
        const rows = await read(db.transaction(store).objectStore(store).getAll());
        if (JSON.stringify(rows).includes(needle)) return true;
      }
      db.close();
    }
    return false;
  }, text);

for (const tier of ['secret', 'seal'] as const) {
  test(`a new ${tier} is stored encrypted at once, before the server has answered`, async ({ page }) => {
    const app = tier === 'secret' ? new SecretsPage(page) : new SealsPage(page);
    await app.signInDirectly();
    await app.unlock();
    await page.getByRole('button', { name: tier === 'secret' ? 'New Secret' : 'New Seal', exact: true }).click();
    await page.getByTestId('note-title-input').fill('Encrypted save');
    await page.getByTestId('tiptap-editor').locator('[contenteditable=true]').fill('Keep this body');
    const release = await holdWrite(page, `${tier}s.create`);
    const card = page.getByTestId('secret-card').filter({ hasText: 'Encrypted save' });
    try {
      await settleModal(page);
      await page.getByTestId(`save-${tier}-btn`).click();
      await expect(page.getByTestId('note-modal')).toHaveCount(0);
      await expect(card).toBeVisible();
      // The change itself is the copy now. A draft next to it would be a second one.
      await expect.poll(() => drafts(page)).toEqual([]);
      expect(await isReadable(page, 'Encrypted save')).toBe(true);
      expect(await isReadable(page, 'Keep this body')).toBe(false);
    } finally {
      release();
    }
    await expect(card.getByTestId(/^(saving|waiting)-flag$/)).toHaveCount(0);
    await page.reload();
    await card.click();
    if (tier === 'seal') await clickModalButton(page, 'decrypt-btn');
    await expect(page.getByTestId('tiptap-editor')).toContainText('Keep this body');
  });
}

test('saving clears its own draft and not a newer one', async ({ page }) => {
  const app = new SecretsPage(page);
  await app.signInDirectly();
  await app.unlock();
  const newSecret = page.getByRole('button', { name: 'New Secret', exact: true });
  await newSecret.click();
  await page.getByTestId('note-title-input').fill('First save');
  await expect.poll(() => drafts(page)).toEqual([expect.objectContaining({ title: 'First save' })]);
  await clickModalButton(page, 'save-secret-btn');
  await expect(page.getByTestId('note-modal')).toHaveCount(0);
  await newSecret.click();
  await page.getByTestId('note-title-input').fill('Newer draft');
  await expect.poll(() => drafts(page)).toEqual([expect.objectContaining({ title: 'Newer draft' })]);
});

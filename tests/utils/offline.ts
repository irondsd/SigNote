import { expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * Tools for specs about losing the connection.
 *
 * The app only opens offline with its service worker, which other specs block:
 * use these inside `test.use({ serviceWorkers: 'allow' })`.
 */

/** Opens a page and waits until the service worker controls it and has stored the app. */
export async function openWithServiceWorker(page: Page, path = '/'): Promise<void> {
  await page.goto(path);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
}

/** Resolves once the text is in the copy of the account's data that survives a reload. */
export async function waitForOfflineCopy(page: Page, text: string): Promise<void> {
  await expect.poll(() => offlineCopyHolds(page, text)).toBe(true);
}

export function offlineCopyHolds(page: Page, text: string): Promise<boolean> {
  return page.evaluate(
    (needle) =>
      new Promise<boolean>((resolve) => {
        const open = indexedDB.open('signote-offline');
        open.onerror = () => resolve(false);
        open.onsuccess = () => {
          const db = open.result;
          const done = (found: boolean) => {
            db.close();
            resolve(found);
          };
          if (!db.objectStoreNames.contains('query-cache')) return done(false);
          const request = db.transaction('query-cache', 'readonly').objectStore('query-cache').getAll();
          request.onerror = () => done(false);
          request.onsuccess = () => done(request.result.join('').includes(needle));
        };
      }),
    text,
  );
}

export const goOffline = (context: BrowserContext): Promise<void> => context.setOffline(true);

export const goOnline = (context: BrowserContext): Promise<void> => context.setOffline(false);

/** The requests matching `url` never reach the server. Returns the undo. */
export async function loseRequests(page: Page, url: string): Promise<() => Promise<void>> {
  await page.context().route(url, (route) => route.abort('connectionfailed'));
  return () => page.context().unroute(url);
}

/** The server handles the requests matching `url`, but its answers get lost. Returns the undo. */
export async function loseAnswers(page: Page, url: string): Promise<() => Promise<void>> {
  await page.context().route(url, async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  });
  return () => page.context().unroute(url);
}

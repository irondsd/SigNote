import { expect, type BrowserContext, type Page } from '@playwright/test';
import type { Address } from 'viem';
import { seedNotes, type SeedNote, type SeededNote } from '../fixtures/seedNotes';
import { createTestSession } from './createTestSession';
import { injectSession } from './injectSession';
import { makeAccount } from './makeAccount';

/**
 * Tools for specs about losing the connection.
 *
 * The app only opens offline with its service worker, which other specs block:
 * use these inside `test.use({ serviceWorkers: 'allow' })`.
 */

export const card = (page: Page, title: string) => page.getByTestId('note-card').filter({ hasText: title });

export const offlineBanner = (page: Page) => page.getByTestId('sync-banner').filter({ hasText: "You're offline" });

/** Signed in, with notes, on a home page that is ready to lose its connection. */
export async function setupOnline(
  page: Page,
  seeds: SeedNote[] = [{ title: 'First note', content: '<p>First body</p>' }],
  visible = seeds[0].title!,
  /** Adds to what was seeded, before the app has seen it. */
  prepare?: (seeded: SeededNote[], address: Address) => Promise<unknown>,
  { waitForCopy = true } = {},
) {
  const { account } = makeAccount();
  const seeded = await seedNotes(account.address, seeds);
  await prepare?.(seeded, account.address);
  await injectSession(page, await createTestSession(account.address));
  await openWithServiceWorker(page);
  await expect(card(page, visible)).toBeVisible();
  if (waitForCopy) await waitForOfflineCopy(page, visible);
  return { address: account.address, seeded };
}

/** Opens a page and waits until the service worker controls it and has stored the app. */
export async function openWithServiceWorker(page: Page, path = '/'): Promise<void> {
  await page.goto(path);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
}

/** Resolves once this device's copy of the account is complete and holds the text. */
export async function waitForOfflineCopy(page: Page, text: string): Promise<void> {
  await expect.poll(() => offlineCopyHolds(page, text, { complete: true })).toBe(true);
}

/** Whether the text is anywhere in what this device keeps of the account: its notes, or other data. */
export function offlineCopyHolds(page: Page, text: string, { complete = false } = {}): Promise<boolean> {
  return page.evaluate(
    async ([needle, mustBeComplete]) => {
      const read = (database: string, store: string) =>
        new Promise<unknown[]>((resolve) => {
          const open = indexedDB.open(database);
          open.onerror = () => resolve([]);
          open.onsuccess = () => {
            const db = open.result;
            const done = (found: unknown[]) => {
              db.close();
              resolve(found);
            };
            if (!db.objectStoreNames.contains(store)) return done([]);
            const request = db.transaction(store, 'readonly').objectStore(store).getAll();
            request.onerror = () => done([]);
            request.onsuccess = () => done(request.result);
          };
        });
      // Databases are not created by looking for them.
      const names = (await indexedDB.databases()).map(({ name }) => name);
      const stored = async (database: string, store: string) => (names.includes(database) ? read(database, store) : []);
      if (mustBeComplete) {
        const copies = (await stored('signote-sync', 'copies')) as { complete: boolean }[];
        if (!copies.some((copy) => copy.complete)) return false;
      }
      const found = [
        ...(await stored('signote-sync', 'notes')),
        ...(await stored('signote-sync', 'tags')),
        ...(await stored('signote-offline', 'query-cache')),
      ];
      return JSON.stringify(found).includes(needle);
    },
    [text, complete] as const,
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

/** The server answers the requests matching `url` with an error. Returns the undo. */
export async function failRequests(page: Page, url: string): Promise<() => Promise<void>> {
  await page
    .context()
    .route(url, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }));
  return () => page.context().unroute(url);
}

/** Resolves once everything typed is safe on this device. A change shows a moment before that. */
export async function savedOnDevice(page: Page): Promise<void> {
  await page.waitForFunction(() => !Object.keys(localStorage).some((key) => key.startsWith('sn_draft')));
}

/** The ids of the attachments this device keeps, sent or not. */
export function filesOnDevice(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open('signote-sync');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const request = db.transaction('files', 'readonly').objectStore('files').getAll();
          request.onsuccess = () => {
            db.close();
            resolve(request.result.map(({ id }: { id: string }) => id));
          };
          request.onerror = () => reject(request.error);
        };
      }),
  );
}

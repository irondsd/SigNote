import { test, expect } from '@playwright/test';
import { NotesPage } from '../pages/NotesPage';

test.describe.configure({ mode: 'parallel' });

test.describe('multi-tab logout', () => {
  test('logging out in one tab immediately logs out other tabs', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    // Open a second tab in the same browser context — shares cookies and BroadcastChannel
    const page2 = await page.context().newPage();
    await page2.goto('/');
    await page2.waitForLoadState('networkidle');

    // Both tabs are authenticated
    await expect(page.getByTestId('sign-out-button').first()).toBeVisible();
    await expect(page2.getByTestId('sign-out-button').first()).toBeVisible();

    // Log out from the first tab
    await page.getByTestId('sign-out-button').first().click();

    // Second tab should immediately transition to unauthenticated state via BroadcastChannel
    await expect(page2.getByTestId('sign-in-button').first()).toBeVisible({ timeout: 5000 });
  });

  // The announcement to other tabs also used to reach the tab that sent it,
  // which signed out a second time. The late duplicate could then clear the
  // cookie of whoever had signed in since, or navigate away underneath them.
  test('signing out ends the session once in the tab that asked', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    const signOuts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/auth/signout')) signOuts.push(request.url());
    });

    await page.getByTestId('sign-out-button').first().click();
    await expect(page.getByTestId('sign-in-button').first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(signOuts).toHaveLength(1);
  });
});

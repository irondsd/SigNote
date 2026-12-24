import { test, expect, type Page } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { seedNotes } from '../fixtures/seedNotes';
import { seedSecrets } from '../fixtures/seedSecrets';
import { seedSeals } from '../fixtures/seedSeals';
import { seedOtpRecords } from '../fixtures/seedOtpRecords';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { clearSession } from '../utils/clearSession';
import { setSecurityPreference } from '../utils/securityPreference';

test.describe.configure({ mode: 'parallel' });

const setup = async (page: Page, startUrl = '/') => {
  const { account } = makeAccount();
  const token = await createTestSession(account.address);
  await injectSession(page, token);
  await page.goto(startUrl);
  return { account };
};

// ─── Access control ──────────────────────────────────────────────────────────

test.describe('access control', () => {
  test('redirects unauthenticated users to home', async ({ page }) => {
    await page.goto('/profile');
    await expect(page).toHaveURL('/');
  });

  test('authenticated user can access profile page', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');
    await expect(page).toHaveURL('/profile');
    await expect(page.getByTestId('profile-address')).toBeVisible();
  });
});

// ─── Overview ────────────────────────────────────────────────────────────────

test.describe('overview', () => {
  test('displays the display name', async ({ page }) => {
    const { account } = await setup(page);
    await page.goto('/profile');

    const displayNameEl = page.getByTestId('profile-address');
    await expect(displayNameEl).toBeVisible();
    await expect(displayNameEl).toContainText(account.address);
  });

  test('keeps a renamed sidebar current without fetching statistics on the notes page', async ({ page }) => {
    await setup(page, '/profile');
    await page.getByRole('button', { name: 'Edit display name' }).click();
    await page.getByRole('textbox', { name: 'Display name' }).fill('Updated name');
    await page.getByRole('button', { name: 'Save display name' }).click();
    const sidebar = page.getByTestId('display-name').first();
    await expect(sidebar).toHaveText('Updated name');

    // The original SIWE token still has the address. A fresh page must read
    // the current name without batching account statistics with notes.
    const requests: string[] = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    const notes = page.waitForResponse((response) => response.url().includes('notes.list'));
    await page.goto('/');
    expect((await notes).url()).not.toContain('profile.');
    await expect(sidebar).toHaveText('Updated name');
    expect(requests.some((path) => path.includes('profile.get'))).toBe(false);
  });

  test('displays member since date', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByText('Member since')).toBeVisible();
  });
});

// ─── Statistics ───────────────────────────────────────────────────────────────

test.describe('statistics', () => {
  test('splits the note count into active and archived', async ({ page }) => {
    const { account } = await setup(page);

    await seedNotes(account.address, [
      { title: 'Active note 1' },
      { title: 'Active note 2' },
      { title: 'Archived note', archived: true },
    ]);

    await clearSession(page);
    await page.goto('/profile');

    await expect(page.getByTestId('notes-count')).toHaveText('2');
    await expect(page.getByTestId('notes-archived-count')).toHaveText('1');
  });

  test('does not count soft-deleted notes', async ({ page }) => {
    const { account } = await setup(page);

    await seedNotes(account.address, [{ title: 'Visible note' }, { title: 'Deleted note', deletedAt: new Date() }]);

    await clearSession(page);
    await page.goto('/profile');

    await expect(page.getByTestId('notes-count')).toHaveText('1');
  });

  test('shows correct secret, seal and auth counts', async ({ page }) => {
    const { account } = await setup(page);
    const { mekBytes } = await seedEncryptionProfile(account.address, 'test-passphrase-abc-123');

    await seedSecrets(account.address, mekBytes, [{ title: 'Secret A' }, { title: 'Secret B' }]);
    await seedSeals(account.address, mekBytes, [{ title: 'Seal A' }, { title: 'Seal B', archived: true }]);
    await seedOtpRecords(account.address, mekBytes, [
      { issuer: 'GitHub' },
      { issuer: 'Google' },
      { issuer: 'Old service', archived: true },
    ]);

    await clearSession(page);
    await page.goto('/profile');

    await expect(page.getByTestId('secrets-count')).toHaveText('2');
    await expect(page.getByTestId('secrets-archived-count')).toHaveText('0');
    await expect(page.getByTestId('seals-count')).toHaveText('1');
    await expect(page.getByTestId('seals-archived-count')).toHaveText('1');
    await expect(page.getByTestId('auth-count')).toHaveText('2');
    await expect(page.getByTestId('auth-archived-count')).toHaveText('1');
  });

  test('shows zero counts for new account with no data', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    for (const tier of ['notes', 'secrets', 'seals', 'auth']) {
      await expect(page.getByTestId(`${tier}-count`)).toHaveText('0');
      await expect(page.getByTestId(`${tier}-archived-count`)).toHaveText('0');
    }
  });
});

// ─── Encryption profile detection ─────────────────────────────────────────────

test.describe('encryption profile', () => {
  test('erase button is disabled when no encryption profile exists', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByTestId('erase-profile-btn')).toBeDisabled();
  });

  test('erase button is enabled when encryption profile exists', async ({ page }) => {
    const { account } = makeAccount();
    await seedEncryptionProfile(account.address, 'test-passphrase-abc-123');

    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/profile');

    await expect(page.getByTestId('erase-profile-btn')).toBeEnabled();
  });
});

// ─── Navigation ───────────────────────────────────────────────────────────────

test.describe('navigation', () => {
  test('sidebar wallet address navigates to /profile', async ({ page }) => {
    await setup(page);

    await page.getByTestId('display-name').first().click();
    await expect(page).toHaveURL('/profile');
  });

  test('change passphrase button is disabled without encryption profile', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByRole('button', { name: 'Change' })).toBeDisabled();
  });

  test('change passphrase button navigates to /change-passphrase when profile is set up', async ({ page }) => {
    const TEST_PASSPHRASE = 'correct-horse-battery-staple-42';
    const { account } = makeAccount();
    await seedEncryptionProfile(account.address, TEST_PASSPHRASE);

    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/profile');

    await page.getByRole('button', { name: 'Change' }).click();
    await expect(page).toHaveURL('/change-passphrase');
  });
});

// ─── Security preferences ────────────────────────────────────────────────────

test.describe('security preferences', () => {
  test('defaults to the conservative answer for a fresh account', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    // Off: the two halves of the encryption key stay apart unless asked.
    await expect(page.getByTestId('pref-cache-server-share')).toHaveAttribute('data-state', 'unchecked');
    // On: codes are hidden until pointed at.
    await expect(page.getByTestId('pref-blur-auth-codes')).toHaveAttribute('data-state', 'checked');
  });

  test('sits directly under Statistics', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByTestId('security-prefs-section')).toBeVisible();

    const titles = await page.locator('[data-slot="card-title"]').allInnerTexts();
    expect(titles.slice(0, 3)).toEqual(['Profile', 'Statistics', 'Security']);
  });

  test('each switch explains the trade behind an info control', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByTestId('pref-cache-server-share-info')).toBeVisible();
    await expect(page.getByTestId('pref-blur-auth-codes-info')).toBeVisible();
  });

  test('turning caching on persists, and warns while it is on', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByTestId('cache-server-share-warning')).toBeHidden();
    await setSecurityPreference(page, 'pref-cache-server-share', true);
    await expect(page.getByTestId('cache-server-share-warning')).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('pref-cache-server-share')).toHaveAttribute('data-state', 'checked');
    // The switch the user did not touch is unchanged: a partial patch must not
    // carry the other column's default onto a row that now means a decision.
    await expect(page.getByTestId('pref-blur-auth-codes')).toHaveAttribute('data-state', 'checked');
  });

  test('turning the code blur off persists', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');

    await setSecurityPreference(page, 'pref-blur-auth-codes', false);

    await page.reload();
    await expect(page.getByTestId('pref-blur-auth-codes')).toHaveAttribute('data-state', 'unchecked');
    await expect(page.getByTestId('pref-cache-server-share')).toHaveAttribute('data-state', 'unchecked');
  });

  test('preferences are per account', async ({ page }) => {
    await setup(page);
    await page.goto('/profile');
    await setSecurityPreference(page, 'pref-blur-auth-codes', false);

    await clearSession(page);
    await setup(page);
    await page.goto('/profile');

    await expect(page.getByTestId('pref-blur-auth-codes')).toHaveAttribute('data-state', 'checked');
  });
});

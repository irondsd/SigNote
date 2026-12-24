import { test, expect, type Page } from '@playwright/test';

import { AuthenticatorPage } from '../pages/AuthenticatorPage';
import { seedOtpRecords } from '../fixtures/seedOtpRecords';
import { trpcData, trpcQuery } from '../utils/trpc';
import { addVirtualAuthenticator } from '../utils/virtualAuthenticator';
import { SERVER_ROUND_TRIP_MS } from '../utils/emailSignIn';

test.describe.configure({ mode: 'parallel' });
test.use({ viewport: { width: 1200, height: 900 } });

/**
 * Chromium's virtual authenticator stands in for Face ID / fingerprint: an
 * internal, user-verifying authenticator with PRF, verifying automatically.
 */

async function passkeyCount(page: Page): Promise<number> {
  return ((await trpcData(await trpcQuery(page.request, 'passkeys.list'))) as unknown[]).length;
}

async function fillPassphraseIfAsked(page: Page) {
  const field = page.getByPlaceholder('Your passphrase');
  // One or the other always follows; `isVisible` alone does not wait for it.
  await expect(field.or(page.getByTestId('auth-biometric-setup')).first()).toBeVisible({ timeout: 25000 });
  if (await field.isVisible()) {
    await field.fill(AuthenticatorPage.PASSPHRASE);
    await page.getByRole('button', { name: 'Unlock' }).last().click();
  }
}

/** Drives `BiometricSetup` to the end, through the extra confirmation a
 *  platform asks for when it withholds PRF at creation. */
async function completeBiometricSetup(page: Page, firstAction: RegExp) {
  const setup = page.getByTestId('auth-biometric-setup');
  await expect(setup).toBeVisible({ timeout: 25000 });
  const go = page.getByTestId('auth-biometric-continue');
  await expect(go).toHaveText(firstAction, { timeout: SERVER_ROUND_TRIP_MS });
  await go.click();
  // Either the extra confirmation or the finished list follows. The Confirm
  // button stays until it is pressed, so once seen it is safe to act on.
  const confirm = setup.getByRole('button', { name: 'Confirm', exact: true });
  await expect(confirm.or(page.getByTestId('auth-card').first())).toBeVisible({ timeout: SERVER_ROUND_TRIP_MS });
  if (await confirm.isVisible()) await confirm.click();
  await expect(setup).toBeHidden({ timeout: SERVER_ROUND_TRIP_MS });
}

async function enrollWithBiometrics(page: Page, firstAction: RegExp) {
  const button = page.getByTestId('auth-trust-biometric');
  await expect(button).toBeEnabled({ timeout: 15000 });
  await button.click();
  await fillPassphraseIfAsked(page);
  await completeBiometricSetup(page, firstAction);
}

test('trusting with biometrics creates one passkey, locks on reload and unlocks with it', async ({ page }) => {
  const authenticator = await addVirtualAuthenticator(page, { prf: true });
  try {
    const authPage = new AuthenticatorPage(page);
    const { address, mekBytes } = await authPage.signInDirectly();
    await seedOtpRecords(address, mekBytes, [{ issuer: 'Alpha' }]);
    await page.reload();

    await enrollWithBiometrics(page, /Create passkey/);
    await expect(authPage.card('Alpha')).toBeVisible();

    // The passkey created for unlocking is the account's sign-in passkey too.
    expect(await passkeyCount(page)).toBe(1);

    // Nothing usable is stored in the clear: a reload has to ask again.
    await page.reload();
    await expect(page.getByTestId('auth-locked')).toBeVisible({ timeout: 15000 });
    await expect(authPage.cards).toHaveCount(0);

    await page.getByTestId('auth-unlock').click();
    await expect(authPage.card('Alpha')).toBeVisible({ timeout: SERVER_ROUND_TRIP_MS });

    await page.getByTestId('auth-lock').click();
    await expect(page.getByTestId('auth-locked')).toBeVisible();
    await expect(authPage.cards).toHaveCount(0);
  } finally {
    await authenticator.dispose();
  }
});

test('waits for the passkey options before offering to create one, and can retry them', async ({ page }) => {
  const authenticator = await addVirtualAuthenticator(page, { prf: true });
  const releases: (() => void)[] = [];
  try {
    const authPage = new AuthenticatorPage(page);
    const { address, mekBytes } = await authPage.signInDirectly();
    await seedOtpRecords(address, mekBytes, [{ issuer: 'Alpha' }]);
    await page.reload();

    // The first request fails and the second is held, so both the retry and the
    // wait for a slow answer are under the test's control.
    let requests = 0;
    await page.route(/\/api\/trpc\/[^?]*passkeys\.registrationOptions/, async (route) => {
      requests += 1;
      if (requests === 1) return route.abort();
      await new Promise<void>((resolve) => releases.push(resolve));
      await route.continue();
    });

    await page.getByTestId('auth-trust-biometric').click();
    await fillPassphraseIfAsked(page);
    await expect(page.getByText('Could not reach SigNote.')).toBeVisible({ timeout: SERVER_ROUND_TRIP_MS });

    const go = page.getByTestId('auth-biometric-continue');
    await go.click();
    await expect.poll(() => releases.length).toBe(1);
    await expect(go).toBeDisabled();

    releases[0]();
    await go.click();
    await expect(authPage.card('Alpha')).toBeVisible({ timeout: SERVER_ROUND_TRIP_MS });
    expect(await passkeyCount(page)).toBe(1);
    expect(requests).toBe(2);
  } finally {
    releases.forEach((release) => release());
    await authenticator.dispose();
  }
});

test('reuses the passkey the account already signs in with', async ({ page }) => {
  const authenticator = await addVirtualAuthenticator(page, { prf: true });
  try {
    const authPage = new AuthenticatorPage(page);
    const { address, mekBytes } = await authPage.signInDirectly();
    await seedOtpRecords(address, mekBytes, [{ issuer: 'Alpha' }]);

    await page.goto('/passkeys');
    await page.getByTestId('add-passkey-btn').click();
    await expect(page.getByTestId('passkey-row')).toHaveCount(1, { timeout: SERVER_ROUND_TRIP_MS });

    await authPage.goto();
    await enrollWithBiometrics(page, /Use my passkey/);
    await expect(authPage.card('Alpha')).toBeVisible();
    expect(await passkeyCount(page)).toBe(1);

    await page.reload();
    await page.getByTestId('auth-unlock').click();
    await expect(authPage.card('Alpha')).toBeVisible({ timeout: SERVER_ROUND_TRIP_MS });
  } finally {
    await authenticator.dispose();
  }
});

test('Profile turns biometrics on for a trusted device, and off again', async ({ page }) => {
  const authenticator = await addVirtualAuthenticator(page, { prf: true });
  try {
    const authPage = new AuthenticatorPage(page);
    const { address, mekBytes } = await authPage.signInDirectly();
    await seedOtpRecords(address, mekBytes, [{ issuer: 'Alpha' }]);
    await page.reload();
    await authPage.enroll(true);

    await page.goto('/profile');
    const toggle = page.getByTestId('pref-auth-biometric');
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: 15000 });
    await toggle.click();

    await expect(page).toHaveURL(/\/auth$/);
    await fillPassphraseIfAsked(page);
    await completeBiometricSetup(page, /Create passkey/);
    await expect(authPage.card('Alpha')).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('auth-locked')).toBeVisible({ timeout: 15000 });

    await page.goto('/profile');
    await expect(toggle).toHaveAttribute('aria-checked', 'true', { timeout: 15000 });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false', { timeout: SERVER_ROUND_TRIP_MS });

    await authPage.goto();
    await expect(authPage.card('Alpha')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('auth-locked')).toHaveCount(0);
  } finally {
    await authenticator.dispose();
  }
});

test('without a platform authenticator the biometric option is not offered', async ({ page }) => {
  const authPage = new AuthenticatorPage(page);
  const { address, mekBytes } = await authPage.signInDirectly();
  await seedOtpRecords(address, mekBytes, [{ issuer: 'Alpha' }]);
  await page.reload();

  await expect(page.getByTestId('auth-trust-device')).toHaveText('Trust this device', { timeout: 15000 });
  await expect(page.getByTestId('auth-trust-biometric')).toHaveCount(0);
});

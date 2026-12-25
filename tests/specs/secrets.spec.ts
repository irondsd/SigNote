import { test, expect } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { seedEncryptionProfile } from '../fixtures/seedEncryptionProfile';
import { seedSecrets } from '../fixtures/seedSecrets';
import { SecretsPage } from '../pages/SecretsPage';
import { clearSession } from '../utils/clearSession';
import { trpcMutationOf, trpcQueryOf, trpcQuery, trpcData } from '../utils/trpc';
import { clickModalButton, pickNoteStyle, settleModal } from '../utils/settleModal';

type SecretRow = { _id: string; title: string; color: string | null; updatedAt: string; encryptedBody: unknown };

test.describe.configure({ mode: 'parallel' });

// ─── Group 1: Create Secret ───────────────────────────────────────────────────

test.describe('create secret', () => {
  test('create secret with title and content', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    const title = `Secret ${Date.now()}`;
    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('My secret content');

    const postPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('save-secret-btn').click();
    await postPromise;

    await expect(secretsPage.secretCard(title)).toBeVisible();
  });

  test('create secret with title only', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    const title = `Title Only Secret ${Date.now()}`;
    await page.getByRole('button', { name: 'New Secret' }).click();
    await page.getByTestId('note-title-input').fill(title);

    const postPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('save-secret-btn').click();
    await postPromise;

    await expect(secretsPage.secretCard(title)).toBeVisible();
  });

  test('save button disabled when both fields empty, enabled after typing title', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await expect(page.getByTestId('save-secret-btn')).toBeDisabled();

    await page.getByTestId('note-title-input').fill('Something');
    await expect(page.getByTestId('save-secret-btn')).toBeEnabled();
  });

  test('create secret with color saves the color field', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    const title = `Color Secret ${Date.now()}`;
    await page.getByRole('button', { name: 'New Secret' }).click();
    await page.getByTestId('note-title-input').fill(title);

    await pickNoteStyle(page, 'Yellow');

    const postPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('save-secret-btn').click();
    await postPromise;

    const secrets = await trpcData<SecretRow[]>(await trpcQuery(page.request, 'secrets.list', {}));
    const created = secrets.find((s) => s.title === title)!;
    expect(created.color).toBe('yellow');
  });

  test('clicking New Secret while locked opens passphrase modal then new secret modal', async ({ page }) => {
    const { account } = makeAccount();
    await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);

    // Locked state: New Secret should prompt for passphrase
    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByPlaceholder('Your passphrase')).toBeVisible();

    // Enter correct passphrase
    await page.getByPlaceholder('Your passphrase').fill(SecretsPage.PASSPHRASE);
    await page.getByRole('button', { name: 'Unlock' }).last().click();

    // After unlocking, the new secret modal should open automatically
    await expect(page.getByTestId('note-title-input')).toBeVisible();
  });
});

// ─── Group 2: View Secret ─────────────────────────────────────────────────────

test.describe('view secret', () => {
  test('card shows encrypted placeholder when locked', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Locked Preview ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title, content: 'Secret body' }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);

    // Encrypted placeholder should be present instead of content
    const card = secretsPage.secretCard(title);
    await expect(card).toBeVisible();
    await expect(card.getByTestId('encrypted-placeholder')).toBeVisible();
  });

  test('card shows decrypted preview text when unlocked', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Unlocked Preview ${Date.now()}`;
    const contentText = 'My decrypted secret preview';
    await seedSecrets(account.address, mekBytes, [{ title, content: contentText }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    const card = secretsPage.secretCard(title);
    await expect(card).toBeVisible();
    await expect(card.getByTestId('encrypted-placeholder')).not.toBeVisible();
    await expect(card).toContainText(contentText);
  });

  test('clicking card when unlocked opens modal with decrypted content', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Open Unlocked ${Date.now()}`;
    const contentText = 'Decrypted modal content';
    await seedSecrets(account.address, mekBytes, [{ title, content: contentText }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();

    await expect(page.getByTestId('note-title')).toBeVisible();
    await expect(page.getByTestId('tiptap-editor')).toContainText(contentText);
  });

  test('a card that cannot be decrypted shows an error instead of opening', async ({ page }) => {
    const { account } = makeAccount();
    await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Undecryptable ${Date.now()}`;
    // Encrypted under a key this vault never had.
    const foreignMek = crypto.getRandomValues(new Uint8Array(32));
    await seedSecrets(account.address, foreignMek, [{ title, content: 'Unreadable content' }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();

    await expect(page.getByText('Could not decrypt this Secret.')).toBeVisible();
    await expect(page.getByTestId('tiptap-editor')).toHaveCount(0);
    await expect(page).toHaveURL(/\/secrets$/);
  });

  test('clicking card when locked opens passphrase modal then secret modal', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Open Locked ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title, content: 'Content after unlock' }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);

    // Click card while locked → triggers passphrase modal
    await secretsPage.secretCard(title).click();
    await expect(page.getByPlaceholder('Your passphrase')).toBeVisible();

    // Unlock via modal
    await page.getByPlaceholder('Your passphrase').fill(SecretsPage.PASSPHRASE);
    await page.getByRole('button', { name: 'Unlock' }).last().click();

    // Secret modal should open after unlock
    await expect(page.getByTestId('note-title')).toBeVisible({ timeout: 20000 });
  });

  test('clicking card when locked shows decrypted content in modal immediately after unlock', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `First Unlock Content ${Date.now()}`;
    const contentText = 'Secret content visible after unlock';
    await seedSecrets(account.address, mekBytes, [{ title, content: contentText }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);

    // Click card while locked
    await secretsPage.secretCard(title).click();
    await expect(page.getByPlaceholder('Your passphrase')).toBeVisible();

    // Unlock
    await page.getByPlaceholder('Your passphrase').fill(SecretsPage.PASSPHRASE);
    await page.getByRole('button', { name: 'Unlock' }).last().click();

    // Modal should show content immediately — without close/reopen
    await expect(page.getByTestId('note-title')).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId('tiptap-editor')).toContainText(contentText, { timeout: 5000 });
  });
});

// ─── Group 3: Edit Secret ─────────────────────────────────────────────────────

test.describe('edit secret', () => {
  test('edit title updates title and bumps updatedAt', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const originalTitle = `Original Secret ${Date.now()}`;
    const updatedTitle = `Updated Secret ${Date.now() + 1}`;
    const [seededSecret] = await seedSecrets(account.address, mekBytes, [{ title: originalTitle }]);
    const originalUpdatedAt = new Date(seededSecret.updatedAt).getTime();

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(originalTitle).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await clickModalButton(page, 'edit-btn');

    await page.getByTestId('note-title-input').fill(updatedTitle);

    const patchPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await clickModalButton(page, 'save-btn');
    await patchPromise;

    await expect(secretsPage.secretCard(updatedTitle)).toBeVisible();

    const secrets = await trpcData<SecretRow[]>(await trpcQuery(page.request, 'secrets.list', {}));
    const updated = secrets.find((s) => s._id === seededSecret._id.toString())!;
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(originalUpdatedAt);
  });

  test('edit content re-encrypts and saves', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Edit Content ${Date.now()}`;
    const originalContent = 'Original content';
    const [seededSecret] = await seedSecrets(account.address, mekBytes, [{ title, content: originalContent }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await clickModalButton(page, 'edit-btn');

    // Clear and type new content in the editor
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Updated secret content');

    const patchPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await clickModalButton(page, 'save-btn');
    await patchPromise;

    // After save, modal returns to view mode — content state reflects the new value
    await expect(page.getByTestId('tiptap-editor')).toContainText('Updated secret content');

    // Verify API confirms encryptedBody was re-encrypted (not null)
    const secrets = await trpcData<SecretRow[]>(await trpcQuery(page.request, 'secrets.list', {}));
    const updated = secrets.find((s) => s._id === seededSecret._id.toString())!;
    expect(updated.encryptedBody).not.toBeNull();
  });
});

// ─── Group 4: Delete Secret ───────────────────────────────────────────────────

test.describe('delete secret', () => {
  test('deleted secret disappears from grid immediately', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `To Delete ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await page.getByTestId('delete-btn').click();

    await expect(secretsPage.secretCard(title)).not.toBeVisible();
  });

  test('deleted secret absent after page reload', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Delete Reload ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    // Wait for the delete to actually commit server-side before reloading —
    // the optimistic UI removal alone doesn't guarantee the request flushed.
    const deletePromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('delete-btn').click();
    await expect(secretsPage.secretCard(title)).not.toBeVisible();
    await deletePromise;

    await clearSession(page);
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(secretsPage.secretCard(title)).not.toBeVisible();
  });

  test('undo delete restores secret', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Undo Delete ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    await page.getByTestId('delete-btn').click();
    await expect(secretsPage.secretCard(title)).not.toBeVisible();

    await page.getByRole('button', { name: 'Undo' }).click();

    await expect(secretsPage.secretCard(title)).toBeVisible();
  });
});

// ─── Group 5: Archive Secret ─────────────────────────────────────────────────

test.describe('archive and unarchive secret', () => {
  test('archive secret moves it to secrets archive page', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Archivable Secret ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);

    const patchPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('archive-btn').click();
    await patchPromise;

    await expect(secretsPage.secretCard(title)).not.toBeVisible();

    await page.goto('/secrets/archive');
    await expect(secretsPage.secretCard(title)).toBeVisible();
  });

  test('unarchive secret moves it back to main secrets grid', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `To Unarchive Secret ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title, archived: true }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();
    // Navigate to archive after unlocking (Unlock button only exists on /secrets)
    await page.goto('/secrets/archive');

    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);

    const patchPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await page.getByTestId('archive-btn').click();
    await patchPromise;

    await expect(secretsPage.secretCard(title)).not.toBeVisible();

    // Clear IDB cache only (preserve sessionStorage so MEK auto-rehydrates)
    await page.evaluate(async () => {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (db.name) indexedDB.deleteDatabase(db.name);
      }
    });

    await page.goto('/secrets');
    await expect(secretsPage.secretCard(title)).toBeVisible();
  });
});

// ─── Group 6: Date Update After Save ─────────────────────────────────────────

test.describe('date update after save', () => {
  test('secret modal shows "Updated seconds ago" after saving edit', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    const title = `Date Update Secret ${Date.now()}`;
    await seedSecrets(account.address, mekBytes, [{ title, content: 'Original secret' }]);

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    await secretsPage.secretCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await clickModalButton(page, 'edit-btn');

    await page.getByTestId('note-title-input').fill(`${title} edited`);

    const patchPromise = page.waitForResponse(trpcMutationOf('secrets.'));
    await clickModalButton(page, 'save-btn');
    await patchPromise;

    await expect(page.getByTestId('note-date')).toContainText('Updated seconds ago');
  });
});

// ─── Group 8: Infinite Scroll Decryption ─────────────────────────────────────

test.describe('infinite scroll decryption', () => {
  test('secrets loaded via infinite scroll are auto-decrypted when already unlocked', async ({ page }) => {
    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);

    // Seed 50 secrets: 'Secret 01' gets lowest position → appears last in desc sort
    await seedSecrets(
      account.address,
      mekBytes,
      Array.from({ length: 50 }, (_, i) => {
        const num = String(i + 1).padStart(2, '0');
        return { title: `Secret ${num}`, content: `Content of Secret ${num}` };
      }),
    );

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await secretsPage.unlock();

    // Page 1 (30 items): Secret 50 → Secret 21
    await expect(secretsPage.secretCard('Secret 50')).toBeVisible();

    // Scroll 1 — load page 2: Secret 20 → Secret 11
    const scroll1 = page.waitForResponse(trpcQueryOf('secrets.list'));
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await scroll1;
    await expect(secretsPage.secretCard('Secret 11')).toBeVisible();

    // Scroll 2 — load page 3: Secret 10 → Secret 01
    const scroll2 = page.waitForResponse(trpcQueryOf('secrets.list'));
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await scroll2;

    // Secret 01 should now be visible on screen
    await expect(secretsPage.secretCard('Secret 01')).toBeVisible();

    // And it should be auto-decrypted: no encrypted placeholder, content visible
    await expect(secretsPage.secretCard('Secret 01').getByTestId('encrypted-placeholder')).not.toBeVisible();
    await expect(secretsPage.secretCard('Secret 01')).toContainText('Content of Secret 01');
  });

  test('keeps loading when visibility changes arrive batched', async ({ page }) => {
    // A busy main thread delivers several queued entries in one callback. Force
    // that: hold each observer's entries briefly and hand them over together.
    await page.addInitScript(() => {
      const Native = window.IntersectionObserver;
      window.IntersectionObserver = class extends Native {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          let queued: IntersectionObserverEntry[] = [];
          super((entries, observer) => {
            queued.push(...entries);
            if (queued.length > entries.length) return;
            setTimeout(() => {
              const batch = queued;
              queued = [];
              callback(batch, observer);
            }, 500);
          }, options);
        }
      };
    });

    const { account } = makeAccount();
    const { mekBytes } = await seedEncryptionProfile(account.address, SecretsPage.PASSPHRASE);
    await seedSecrets(
      account.address,
      mekBytes,
      Array.from({ length: 35 }, (_, i) => ({ title: `Batch ${String(i + 1).padStart(2, '0')}`, content: 'x' })),
    );

    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly(account.address);
    await expect(secretsPage.secretCard('Batch 06')).toBeVisible();
    // Two frames: the sentinel's "out of view" entry is queued before it moves.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              window.scrollTo(0, document.body.scrollHeight);
              resolve();
            }),
          ),
        ),
    );
    await expect(secretsPage.secretCard('Batch 01')).toBeVisible();
  });
});

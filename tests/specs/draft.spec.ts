import { test, expect, type Page } from '@playwright/test';
import { seedNotes } from '../fixtures/seedNotes';
import { seedSecrets } from '../fixtures/seedSecrets';
import { NotesPage } from '../pages/NotesPage';
import { SecretsPage } from '../pages/SecretsPage';
import { SealsPage } from '../pages/SealsPage';
import { clearSession } from '../utils/clearSession';
import { trpcMutationOf } from '../utils/trpc';
import { clickModalButton } from '../utils/settleModal';
import { decryptDraftBody } from '../utils/vaultCrypto';

test.describe.configure({ mode: 'parallel' });

const DRAFT_KEY = 'sn_draft';

// ─── Helpers ─────────────────────────────────────────────────────────────────

const getDraft = (page: Page) =>
  page.evaluate((key) => {
    return (
      Object.keys(localStorage)
        .filter((entry) => entry === key || entry.startsWith(`${key}:`))
        .map((entry) => JSON.parse(localStorage.getItem(entry)!))
        .sort((a, b) => b.savedAt - a.savedAt)[0] ?? null
    );
  }, DRAFT_KEY);

/**
 * The stored draft's body, decrypted for a Secret or Seal.
 *
 * Wait for this, not for the title or for "some ciphertext": the title is typed
 * first, so a checkpoint that lands before the body is a draft with the right
 * title and an empty paragraph.
 */
const getDraftBody = async (page: Page, mekBytes?: Uint8Array): Promise<string> => {
  const draft = await getDraft(page);
  if (draft?.enc && mekBytes) return decryptDraftBody(draft.enc, mekBytes);
  return draft?.content ?? '';
};

/** The whole slot as one string, so an assertion cannot miss a stray copy. */
const readLocalStorage = (page: Page) => page.evaluate(() => JSON.stringify(localStorage));

const seedDraft = (page: Page, data: { type: 'note' | 'secret' | 'seal'; title: string; content: string }) =>
  page.evaluate(({ key, draft }) => localStorage.setItem(key, JSON.stringify({ ...draft, savedAt: Date.now() })), {
    key: DRAFT_KEY,
    draft: data,
  });

// ─── Group 1: Draft saving ────────────────────────────────────────────────────

test.describe('draft saving', () => {
  test('saves note draft to localStorage after typing content', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill('My Draft');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Draft body here');

    // Saving is debounced, so wait for the finished text rather than a fixed time.
    await expect.poll(() => getDraftBody(page)).toContain('Draft body here');

    const draft = await getDraft(page);
    expect(draft).not.toBeNull();
    expect(draft.type).toBe('note');
    expect(draft.title).toBe('My Draft');
    expect(draft.content).toContain('Draft body here');
    expect(draft.savedAt).toBeGreaterThan(0);
  });

  test('saves title-only drafts', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    // Only fill in the title — leave content empty
    await page.getByTestId('note-title-input').fill('Title only, no content');
    await expect.poll(() => getDraft(page)).toMatchObject({ title: 'Title only, no content' });
  });

  test('new draft overwrites old draft', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    // First modal session — type content A
    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill('First draft');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Content A');
    await expect
      .poll(() => getDraft(page), { timeout: 5000 })
      .toMatchObject({
        title: 'First draft',
        type: 'note',
        content: expect.stringContaining('Content A'),
      });

    // Close modal (without saving) — confirm discard, then open a new one
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByTestId('note-title-input')).toHaveCount(0); // wait for modal to fully close
    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill('Second draft');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Content B');
    await expect
      .poll(() => getDraft(page), { timeout: 5000 })
      .toMatchObject({
        title: 'Second draft',
        type: 'note',
        content: expect.stringContaining('Content B'),
      });

    const draft = await getDraft(page);
    expect(draft?.content).toContain('Content B');
    expect(draft?.content).not.toContain('Content A');
    // Each editor has its own slot, so look past the newest one too.
    await expect(readLocalStorage(page)).resolves.not.toContain('Content A');
  });

  test('saves draft for secrets', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    const { mekBytes } = await secretsPage.signInDirectly();
    await secretsPage.unlock();

    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill('Secret Draft');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('My private secret body');
    await expect.poll(() => getDraftBody(page, mekBytes)).toContain('My private secret body');

    const draft = await getDraft(page);
    expect(draft.type).toBe('secret');
    expect(draft.savedAt).toBeGreaterThan(0);
    // The title stays readable — it is a plaintext column on the server too,
    // and the recovery toast has to name the draft without a key. The body
    // does not.
    expect(draft.title).toBe('Secret Draft');
    expect(draft.content).toBeUndefined();
    await expect(readLocalStorage(page)).resolves.not.toContain('My private secret body');
  });

  test('saves draft for seals', async ({ page }) => {
    const sealsPage = new SealsPage(page);
    const { mekBytes } = await sealsPage.signInDirectly();
    await sealsPage.unlock();

    await page.getByRole('button', { name: 'New Seal' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill('Seal Draft');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('My private seal body');
    await expect.poll(() => getDraftBody(page, mekBytes)).toContain('My private seal body');

    const draft = await getDraft(page);
    expect(draft.type).toBe('seal');
    expect(draft.title).toBe('Seal Draft');
    expect(draft.content).toBeUndefined();
    await expect(readLocalStorage(page)).resolves.not.toContain('My private seal body');
  });
});

// ─── Group 2: Draft discard clears localStorage ──────────────────────────────

test.describe('discard clears draft', () => {
  test('clicking Discard on new note modal removes draft from localStorage', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await page.getByTestId('note-title-input').fill('Draft to discard');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('Some content');

    // Wait for debounce to save the draft
    await expect.poll(() => getDraftBody(page), { timeout: 5000 }).toContain('Some content');

    // Cancel → confirm dialog → Discard
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(page.getByTestId('note-title-input')).toHaveCount(0);

    // Draft must be gone
    expect(await getDraft(page)).toBeNull();

    // Reload — no draft toast should appear
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved')).not.toBeVisible();
  });
});

// ─── Group 3: Draft toast ─────────────────────────────────────────────────────

test.describe('draft toast', () => {
  test('shows toast on app load when a note draft exists', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await seedDraft(page, { type: 'note', title: 'My Saved Draft', content: '<p>Body</p>' });

    // Hard reload so DraftToast remounts and detects the draft in localStorage
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });

    await expect(page.getByText('You have an unsaved note draft')).toBeVisible();
    await expect(page.getByText('"My Saved Draft"')).toBeVisible();
  });

  test('shows Untitled when draft title is empty', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await seedDraft(page, { type: 'note', title: '', content: '<p>Some body</p>' });

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });

    await expect(page.getByText('You have an unsaved note draft')).toBeVisible();
    await expect(page.getByText('"Untitled"')).toBeVisible();
  });

  test('does not show toast when no draft in localStorage', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInWithWallet();

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });

    await expect(page.getByText('You have an unsaved')).not.toBeVisible();
  });

  test('Dismiss clears localStorage and removes the toast', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await seedDraft(page, { type: 'note', title: 'Draft to dismiss', content: '<p>Body</p>' });

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved note draft')).toBeVisible();

    await page.getByRole('button', { name: 'Dismiss' }).click();

    // Toast gone
    await expect(page.getByText('You have an unsaved note draft')).not.toBeVisible();
    // Draft removed from localStorage
    expect(await getDraft(page)).toBeNull();
  });

  test('toast shows correct type label for secrets', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await page.goto('/');
    await seedDraft(page, {
      type: 'secret',
      title: 'My Secret',
      content: '<p>My secret body</p>',
    });

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });

    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible();
    await expect(page.getByText('"My Secret"')).toBeVisible();
  });
});

// ─── Group 3: Note draft restore ─────────────────────────────────────────────

test.describe('note draft restore', () => {
  test('Continue navigates to notes page and opens modal with draft content', async ({ page }) => {
    // Start on /archive so clicking Continue causes a navigation to /
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await page.goto('/archive');

    const title = 'Restored Title';
    const content = 'Restored body content';
    await seedDraft(page, { type: 'note', title, content: `<p>${content}</p>` });

    // Hard reload — DraftToast remounts on /archive and shows toast
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved note draft')).toBeVisible();

    // Continue soft-navigates to / and opens modal with draft content
    await page.getByRole('button', { name: 'Continue' }).click();

    // Modal opens with draft content pre-filled
    await expect(page.getByTestId('note-title-input')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content);
  });

  test('draft is cleared from localStorage after saving the restored note', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();
    await page.goto('/archive');

    const title = 'Draft to save';
    const content = 'Content that should be saved';
    await seedDraft(page, { type: 'note', title, content: `<p>${content}</p>` });

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved note draft')).toBeVisible();

    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible({ timeout: 10000 });

    // Save the note
    const postPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await clickModalButton(page, 'save-note-btn');
    await postPromise;

    // Draft should be cleared
    await expect.poll(() => getDraft(page)).toBeNull();
  });
});

// ─── Group 4: Vault draft restore ────────────────────────────────────────────

test.describe('vault draft restore', () => {
  // These two seed plaintext drafts on purpose: that is the shape written
  // before draft encryption shipped, and it has to keep restoring for one
  // release rather than stranding whatever the user was in the middle of.
  test('Continue for a legacy plaintext secret draft opens modal with content', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    const title = 'Locked Secret Draft';
    const content = 'Sensitive content';

    // Seed draft directly to simulate an "accidental close" (tab closed, crash, etc.)
    await seedDraft(page, { type: 'secret', title, content: `<p>${content}</p>` });

    // Clear sessionStorage to simulate a locked session on next page load
    await page.evaluate(() => sessionStorage.clear());

    // Hard reload — DraftToast shows, vault is locked
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible();

    // Continue navigates to /secrets and opens modal — no passphrase needed
    await page.getByRole('button', { name: 'Continue' }).click();

    // Passphrase modal should NOT appear
    await expect(page.getByPlaceholder('Your passphrase')).not.toBeVisible();

    // Modal opens with draft content
    await expect(page.getByTestId('note-title-input')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content);
  });

  test('Continue for a legacy plaintext seal draft opens modal with content', async ({ page }) => {
    const sealsPage = new SealsPage(page);
    await sealsPage.signInDirectly();
    await sealsPage.unlock();

    const title = 'Restored Seal';
    const content = 'Seal draft content';

    // Seed draft directly to simulate an "accidental close" (tab closed, crash, etc.)
    await seedDraft(page, { type: 'seal', title, content: `<p>${content}</p>` });
    await page.evaluate(() => sessionStorage.clear());

    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved seal draft')).toBeVisible();

    await page.getByRole('button', { name: 'Continue' }).click();

    // Passphrase modal should NOT appear
    await expect(page.getByPlaceholder('Your passphrase')).not.toBeVisible();

    // Modal opens with draft content
    await expect(page.getByTestId('note-title-input')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('note-title-input')).toHaveValue(title);
    await expect(page.getByTestId('tiptap-editor')).toContainText(content, { timeout: 5000 });
  });

  test('Continue for already-unlocked session navigates directly without passphrase modal', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    // Seed draft directly — do NOT clear sessionStorage so MEK is still rehydratable on next load
    await seedDraft(page, { type: 'secret', title: 'Unlocked Secret Draft', content: '<p>Unlocked body</p>' });
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible();

    await page.getByRole('button', { name: 'Continue' }).click();

    // Passphrase modal should NOT appear
    await expect(page.getByPlaceholder('Your passphrase')).not.toBeVisible();

    // Modal opens directly with draft content
    await expect(page.getByTestId('note-title-input')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('note-title-input')).toHaveValue('Unlocked Secret Draft');
  });
});

// ─── Encrypted drafts ────────────────────────────────────────────────────────

/**
 * A Secret or Seal draft is a copy of the note's body sitting on the user's
 * disk. It used to sit there in the clear — surviving the lock, the reload and
 * the sign-out that were supposed to take it away. The body is now encrypted
 * with a key derived from the MEK when the editor opens, which is also what
 * lets an editor keep checkpointing after an auto-lock takes the MEK away.
 */
test.describe('encrypted drafts', () => {
  /** Opens the New Secret modal and types a body, returning once it is on disk. */
  async function typeSecretDraft(page: Page, mekBytes: Uint8Array, title: string, body: string) {
    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(body);
    await expect.poll(() => getDraftBody(page, mekBytes)).toContain(body);
  }

  test('a Secret draft stays ciphertext across a lock and a reload', async ({ page }) => {
    const body = 'AUDIT_ONLY_PLAINTEXT_DRAFT_85901';
    const secretsPage = new SecretsPage(page);
    const { mekBytes } = await secretsPage.signInDirectly();
    await secretsPage.unlock();
    await typeSecretDraft(page, mekBytes, 'Draft probe', body);

    // Hard lock, then reload: exactly the state the audit probe ended in.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible({ timeout: 10000 });

    await expect(readLocalStorage(page)).resolves.not.toContain(body);
    expect((await getDraft(page)).content).toBeUndefined();
  });

  test('keeps the draft encrypted while locked and resumes checkpointing after unlock', async ({ page }) => {
    const body = 'TYPED_AFTER_UNLOCK_PROBE';
    const secretsPage = new SecretsPage(page);
    const { mekBytes } = await secretsPage.signInDirectly();
    await secretsPage.unlock();

    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill('Locked mid-edit');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type('before lock');
    await expect.poll(() => getDraftBody(page, mekBytes)).toContain('before lock');

    // Hard lock preserves the draft, but the covered editor cannot be used
    // until the passphrase has unlocked it again.
    await page.clock.install();
    await page.getByTestId('tiptap-editor').click();
    await page.clock.fastForward(5 * 60_000 + 1000);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('enc_device_share_v1'))).toBeNull();

    await expect(page.getByTestId('tiptap-editor')).not.toBeVisible();
    expect((await getDraft(page)).enc.ciphertext).toBeTruthy();
    expect((await getDraft(page)).content).toBeUndefined();
    await expect(readLocalStorage(page)).resolves.not.toContain('before lock');
    await page.getByTestId('reveal-content-btn').click();
    await page.getByPlaceholder('Your passphrase').fill(SecretsPage.PASSPHRASE);
    await page.getByRole('button', { name: 'Unlock', exact: true }).last().click();
    await expect(page.getByTestId('tiptap-editor')).toBeVisible();
    await expect(page.getByTestId('tiptap-editor')).toContainText('before lock');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(body);

    await expect.poll(() => getDraftBody(page, mekBytes)).toContain(body);
    await expect(readLocalStorage(page)).resolves.not.toContain(body);
  });

  test('recovering after a soft lock asks for nothing', async ({ page }) => {
    const body = 'SOFT_LOCK_RECOVERY_BODY';
    const secretsPage = new SecretsPage(page);
    const { mekBytes } = await secretsPage.signInDirectly();
    await secretsPage.unlock();
    await typeSecretDraft(page, mekBytes, 'Soft locked draft', body);

    // A reload with the device share intact is a soft lock: the MEK rebuilds
    // itself, so recovery costs the user nothing it did not cost before.
    await page.reload();
    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByPlaceholder('Your passphrase')).not.toBeVisible();
    await expect(page.getByTestId('note-title-input')).toHaveValue('Soft locked draft', { timeout: 10000 });
    await expect(page.getByTestId('tiptap-editor')).toContainText(body);
  });

  test('recovering after a hard lock asks for the passphrase, then opens', async ({ page }) => {
    const body = 'HARD_LOCK_RECOVERY_BODY';
    const secretsPage = new SecretsPage(page);
    const { mekBytes } = await secretsPage.signInDirectly();
    await secretsPage.unlock();
    await typeSecretDraft(page, mekBytes, 'Hard locked draft', body);

    // No device share left: the same passphrase the content would need anyway.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await expect(page.getByText('You have an unsaved secret draft')).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByPlaceholder('Your passphrase')).toBeVisible({ timeout: 10000 });
    await page.getByPlaceholder('Your passphrase').fill(SecretsPage.PASSPHRASE);
    await page.getByPlaceholder('Your passphrase').press('Enter');

    await expect(page.getByTestId('note-title-input')).toHaveValue('Hard locked draft', { timeout: 10000 });
    await expect(page.getByTestId('tiptap-editor')).toContainText(body);
  });
});

// ─── Unsaved Changes Confirmation ───────────────────────────────────────────

test.describe('unsaved changes confirmation', () => {
  test('closing note modal with unsaved edits shows confirmation', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    await seedNotes(address, [{ title: 'Unsaved Test', content: 'original' }]);
    await clearSession(page);
    await page.reload();

    // Open note modal and edit
    await notesPage.noteCard('Unsaved Test').click();
    await clickModalButton(page, 'edit-btn');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(' modified');

    // Try to close via X — should show confirmation
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();

    // Cancel keeps editing — scope to the confirm dialog to avoid hitting modal footer's Cancel button
    await page.getByTestId('confirm-discard-dialog').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('note-modal')).toBeVisible();
  });

  test('discard button closes modal and discards changes', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    await seedNotes(address, [{ title: 'Discard Test', content: 'original content' }]);
    await clearSession(page);
    await page.reload();

    // Open, edit, close, discard
    await notesPage.noteCard('Discard Test').click();
    await clickModalButton(page, 'edit-btn');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.type(' extra');

    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();
    await page.getByRole('button', { name: 'Discard', exact: true }).click();

    // Modal should be closed
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });

  test('closing note modal without changes does NOT show confirmation', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    await seedNotes(address, [{ title: 'NoConfirm Test' }]);
    await clearSession(page);
    await page.reload();

    // Open note modal in view mode (no edits)
    await notesPage.noteCard('NoConfirm Test').click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    // Close — should NOT show confirmation dialog
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Discard unsaved changes?')).not.toBeVisible();
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });

  test('new note modal with content shows confirmation on cancel', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill('Draft title');

    // Cancel — should show confirmation
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();

    // Discard closes
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });

  test('new note modal with empty content does NOT show confirmation', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    // Cancel with no content — should close immediately
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Discard unsaved changes?')).not.toBeVisible();
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });

  test('new secret modal with content shows confirmation on cancel', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    await secretsPage.signInDirectly();
    await secretsPage.unlock();

    await page.getByRole('button', { name: 'New Secret' }).click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();
    await page.getByTestId('note-title-input').fill('Secret draft');

    // Cancel — should show confirmation
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Discard unsaved changes?')).toBeVisible();
  });

  test('clicking checkbox in view mode in a secret does NOT trigger discard dialog on close', async ({ page }) => {
    const secretsPage = new SecretsPage(page);
    const { address, mekBytes } = await secretsPage.signInDirectly();
    const checkboxContent =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Secret task</p></li></ul>';
    await seedSecrets(address, mekBytes, [{ title: 'Secret Checkbox Test', content: checkboxContent }]);
    await clearSession(page);
    await page.reload();
    await secretsPage.unlock();

    await secretsPage.secretCard('Secret Checkbox Test').click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    // Click the checkbox in view mode (not editing)
    await page.getByTestId('tiptap-editor').getByRole('checkbox').click();

    // Close — should NOT show confirmation dialog
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Discard unsaved changes?')).not.toBeVisible();
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });

  test('clicking checkbox in view mode does NOT trigger discard dialog on close', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const checkboxContent =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Task item</p></li></ul>';
    await seedNotes(address, [{ title: 'Checkbox Test', content: checkboxContent }]);
    await clearSession(page);
    await page.reload();

    await notesPage.noteCard('Checkbox Test').click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    // Click the checkbox in view mode (not editing)
    await page.getByTestId('tiptap-editor').getByRole('checkbox').click();

    // Close — should NOT show confirmation dialog
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByText('Discard unsaved changes?')).not.toBeVisible();
    await expect(page.getByTestId('note-modal')).toHaveCount(0);
  });
});

import { test, expect } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { seedNotes } from '../fixtures/seedNotes';
import { NotesPage } from '../pages/NotesPage';
import { clearSession } from '../utils/clearSession';
import { trpcMutationOf, trpcQuery, trpcData } from '../utils/trpc';
import { pickNoteStyle, settleModal } from '../utils/settleModal';

type NoteRow = { _id: string; title: string; content: string; color: string | null; updatedAt: string };

test.describe.configure({ mode: 'parallel' });

test('opening the first page shares fresh tags and reports notes request timings', async ({ page }) => {
  const { account } = makeAccount();
  await seedNotes(account.address, [{ title: 'First page' }]);
  const tags: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.includes('tags.list')) tags.push(req.url());
  });
  const response = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith('/notes.list'));
  const notes = new NotesPage(page);
  await notes.signInDirectly(account.address);
  const timing = (await response).headers()['server-timing'];
  for (const phase of ['auth', 'session_db', 'begin', 'account_lock', 'notes_sql', 'total']) {
    expect(timing).toContain(phase + ';dur=');
  }
  await expect(notes.noteCard('First page')).toBeVisible();
  // Idle prefetch starts once all visible queries have finished.
  await page.waitForFunction(() =>
    performance.getEntriesByType('resource').some((r) => r.name.includes('secrets.list')),
  );
  expect(tags).toHaveLength(1);
});

test('returning to a recently loaded list picks up another device’s note', async ({ page }) => {
  const { account } = makeAccount();
  await seedNotes(account.address, [{ title: 'Already here' }]);
  const notes = new NotesPage(page);
  await notes.signInDirectly(account.address);
  await expect(notes.noteCard('Already here')).toBeVisible();

  // Write outside this browser so no local mutation invalidates its fresh cache.
  await seedNotes(account.address, [{ title: 'From another device' }]);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
  await expect(notes.noteCard('From another device')).toBeVisible();
});

// ─── Group 1: Create Note ────────────────────────────────────────────────────

test.describe('create note', () => {
  test('create note with title and content', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    const title = `Test Note ${Date.now()}`;
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('save-note-btn').click();

    await expect(notesPage.noteCard(title)).toBeVisible();
  });

  test('create note with title only', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    const title = `Title Only ${Date.now()}`;
    await page.getByTestId('note-title-input').fill(title);
    await page.getByTestId('save-note-btn').click();

    await expect(notesPage.noteCard(title)).toBeVisible();
  });

  test('save button disabled when both fields empty, enabled after typing title', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-title-input')).toBeVisible();

    await expect(page.getByTestId('save-note-btn')).toBeDisabled();

    await page.getByTestId('note-title-input').fill('Something');
    await expect(page.getByTestId('save-note-btn')).toBeEnabled();
  });

  test('create note with color saves the color field', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    const title = `Color Note ${Date.now()}`;
    await page.getByTestId('note-title-input').fill(title);

    await pickNoteStyle(page, 'Yellow');

    const postPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('save-note-btn').click();
    await postPromise;

    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const created = notes.find((n) => n.title === title);
    expect(created!.color).toBe('yellow');
  });
});

// ─── Group 2: Archive / Unarchive ───────────────────────────────────────────

test.describe('archive and unarchive', () => {
  test('archive note moves it to archive page', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Archivable ${Date.now()}`;
    await seedNotes(account.address, [{ title }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();

    await settleModal(page);
    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('archive-btn').click();
    await patchPromise;

    await expect(notesPage.noteCard(title)).not.toBeVisible();

    await page.goto('/archive');
    await expect(notesPage.noteCard(title)).toBeVisible();
  });

  test('archived notes do not appear in the main list', async ({ page }) => {
    const { account } = makeAccount();
    const tag = `archmain${Date.now()}`;
    await seedNotes(account.address, [{ title: `${tag} active` }, { title: `${tag} archived`, archived: true }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await expect(notesPage.noteCard(`${tag} active`)).toBeVisible({ timeout: 10000 });
    await expect(notesPage.noteCard(`${tag} archived`)).not.toBeVisible();
  });

  test('unarchive note moves it back to main grid', async ({ page }) => {
    const { account } = makeAccount();
    const title = `To Unarchive ${Date.now()}`;
    await seedNotes(account.address, [{ title, archived: true }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);
    await notesPage.goto('/archive');

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();

    await settleModal(page);
    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('archive-btn').click();
    await patchPromise;

    await expect(notesPage.noteCard(title)).not.toBeVisible();

    await clearSession(page);
    await page.goto('/');
    await expect(notesPage.noteCard(title)).toBeVisible();
  });
});

// ─── Group 3: Delete ─────────────────────────────────────────────────────────

test.describe('delete note', () => {
  test('delete note disappears from grid immediately', async ({ page }) => {
    const { account } = makeAccount();
    const title = `To Delete ${Date.now()}`;
    await seedNotes(account.address, [{ title }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('delete-btn').click();

    await expect(notesPage.noteCard(title)).not.toBeVisible();
  });

  test('deleted note absent after page reload', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Delete Reload ${Date.now()}`;
    await seedNotes(account.address, [{ title }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    // Wait for the delete to actually commit server-side before reloading —
    // the optimistic UI removal alone doesn't guarantee the request flushed.
    await settleModal(page);
    const deletePromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('delete-btn').click();
    await expect(notesPage.noteCard(title)).not.toBeVisible();
    await deletePromise;

    await clearSession(page);
    await page.reload();
    await expect(page.getByTestId('display-name').first()).toBeVisible({ timeout: 10000 });
    await expect(notesPage.noteCard(title)).not.toBeVisible();
  });

  test('undo delete restores note', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Undo Delete ${Date.now()}`;
    await seedNotes(account.address, [{ title }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await settleModal(page);
    await page.getByTestId('delete-btn').click();
    await expect(notesPage.noteCard(title)).not.toBeVisible();

    await page.getByRole('button', { name: 'Undo' }).click();

    await expect(notesPage.noteCard(title)).toBeVisible();
  });
});

// ─── Group 5: Edit Note ───────────────────────────────────────────────────────

test.describe('edit note', () => {
  test('edit note content updates content field', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Content Edit ${Date.now()}`;
    const [seededNote] = await seedNotes(account.address, [{ title, content: '<p>Old content</p>' }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('edit-btn').click();

    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.press('Meta+a');
    await page.keyboard.type('New content');

    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('save-btn').click();
    await patchPromise;

    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const updated = notes.find((n) => n._id === seededNote._id.toString())!;
    expect(updated.content).toContain('New content');
  });

  test('edit note updates title and bumps updatedAt', async ({ page }) => {
    const { account } = makeAccount();
    const originalTitle = `Original ${Date.now()}`;
    const updatedTitle = `Updated ${Date.now() + 1}`;
    const [seededNote] = await seedNotes(account.address, [{ title: originalTitle }]);
    const originalUpdatedAt = new Date(seededNote.updatedAt).getTime();

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(originalTitle).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('edit-btn').click();

    await page.getByTestId('note-title-input').fill(updatedTitle);

    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('save-btn').click();
    await patchPromise;

    // Updated title visible on card
    await expect(notesPage.noteCard(updatedTitle)).toBeVisible();

    // updatedAt must have increased
    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const updated = notes.find((n) => n._id === seededNote._id.toString())!;
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(originalUpdatedAt);
  });
  test('cancel edit reverts title and content changes without saving', async ({ page }) => {
    const { account } = makeAccount();
    const originalTitle = `Cancel Test ${Date.now()}`;
    const originalContent = '<p>Original content</p>';
    const [seededNote] = await seedNotes(account.address, [{ title: originalTitle, content: originalContent }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(originalTitle).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('edit-btn').click();

    // Change title and content
    await page.getByTestId('note-title-input').fill('Changed Title');
    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.press('Meta+a');
    await page.keyboard.type('Changed content');

    // Click Cancel — no PATCH request should fire
    let patchFired = false;
    page.on('request', (req) => {
      if (req.url().includes('/api/trpc/notes.') && req.method() === 'POST') patchFired = true;
    });
    await page.getByTestId('note-modal').getByRole('button', { name: 'Cancel' }).click();

    // Modal should return to view mode showing the original title
    await expect(page.getByTestId('note-title')).toHaveText(originalTitle);
    expect(patchFired).toBe(false);

    // API confirms the note is unchanged
    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const unchanged = notes.find((n) => n._id === seededNote._id.toString())!;
    expect(unchanged.title).toBe(originalTitle);
    expect(unchanged.content).toBe(originalContent);
  });
});

// ─── Group 6: Color ───────────────────────────────────────────────────────────

test.describe('note color', () => {
  test('change color applies to card and does not bump updatedAt', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Color Test ${Date.now()}`;
    const [seededNote] = await seedNotes(account.address, [{ title }]);
    const originalUpdatedAt = new Date(seededNote.updatedAt).getTime();

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();

    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await pickNoteStyle(page, 'Yellow');
    await patchPromise;

    // Card should have a non-default background color
    const card = notesPage.noteCard(title);
    const bgColor = await card.evaluate((el) => window.getComputedStyle(el).backgroundColor);
    expect(bgColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(bgColor).not.toBe('transparent');

    // updatedAt must NOT have changed
    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const updated = notes.find((n) => n._id === seededNote._id.toString())!;
    expect(new Date(updated.updatedAt).getTime()).toBe(originalUpdatedAt);
  });

  test('reset color to default clears color field', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Reset Color ${Date.now()}`;
    const [seededNote] = await seedNotes(account.address, [{ title, color: 'blue' }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();

    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await pickNoteStyle(page, 'Default');
    await patchPromise;

    const notes = await trpcData<NoteRow[]>(await trpcQuery(page.request, 'notes.list', {}));
    const updated = notes.find((n) => n._id === seededNote._id.toString())!;
    expect(updated.color).toBeNull();
  });
});

// ─── Group 6: Date Update After Save ─────────────────────────────────────────

test.describe('date update after save', () => {
  test('note modal shows "Updated seconds ago" after saving edit', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Date Update Note ${Date.now()}`;
    await seedNotes(account.address, [{ title, content: '<p>Original content</p>' }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-title')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('edit-btn').click();

    await page.getByTestId('note-title-input').fill(`${title} edited`);

    const patchPromise = page.waitForResponse(trpcMutationOf('notes.'));
    await page.getByTestId('save-btn').click();
    await patchPromise;

    await expect(page.getByTestId('note-date')).toContainText('Updated seconds ago');
  });
});

// ─── Group 7: Modal Max Height ────────────────────────────────────────────────

test.describe('modal max height', () => {
  const bigContent = Array.from({ length: 200 }, (_, i) => `<p>Line ${i + 1}</p>`).join('');

  test('new note modal height is capped at 90% of window height', async ({ page }) => {
    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly();

    await page.getByTestId('new-note-btn').click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    await page.getByTestId('tiptap-editor').click();
    await page.keyboard.press('Enter');
    for (let i = 0; i < 200; i++) {
      await page.keyboard.press('Enter');
    }

    await settleModal(page);

    const modalBox = await page.getByTestId('note-modal').boundingBox();
    const windowHeight = await page.evaluate(() => window.innerHeight);

    expect(modalBox!.height).toBeLessThanOrEqual(windowHeight * 0.9 + 2);
  });

  test('note modal in view mode height is capped at 90% of window height', async ({ page }) => {
    const { account } = makeAccount();
    const title = `View Height ${Date.now()}`;
    await seedNotes(account.address, [{ title, content: bigContent }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    await settleModal(page);

    const modalBox = await page.getByTestId('note-modal').boundingBox();
    const windowHeight = await page.evaluate(() => window.innerHeight);

    expect(modalBox!.height).toBeLessThanOrEqual(windowHeight * 0.9 + 2);
  });

  test('note modal in edit mode height is capped at 90% of window height', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Edit Height ${Date.now()}`;
    await seedNotes(account.address, [{ title, content: bigContent }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);

    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-modal')).toBeVisible();
    await settleModal(page);
    await page.getByTestId('edit-btn').click();

    await settleModal(page);

    const modalBox = await page.getByTestId('note-modal').boundingBox();
    const windowHeight = await page.evaluate(() => window.innerHeight);

    expect(modalBox!.height).toBeLessThanOrEqual(windowHeight * 0.9 + 2);
  });
});

// ─── Group 8: Modal Text Selection ──────────────────────────────────────────

test.describe('modal text selection', () => {
  test.use({ viewport: { width: 400, height: 812 }, isMobile: true, hasTouch: true });

  test('select all from the note body cannot include modal chrome or background cards', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Selection Title ${Date.now()}`;
    const firstLine = 'FIRST NOTE LINE';
    const lastLine = 'LAST NOTE LINE';
    const backgroundTitle = 'BACKGROUND CARD MUST NOT COPY';
    const content = [firstLine, ...Array.from({ length: 80 }, (_, i) => `Middle line ${i + 1}`), lastLine]
      .map((line) => `<p>${line}</p>`)
      .join('');

    await seedNotes(account.address, [
      { title, content },
      { title: backgroundTitle, content: '<p>Background preview text</p>' },
    ]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);
    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    await page.getByTestId('tiptap-editor').evaluate((container) => {
      const firstText = container.querySelector('.ProseMirror p')?.firstChild;
      if (!firstText) throw new Error('Expected note text');
      const range = document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(firstText, Math.min(5, firstText.textContent?.length ?? 0));
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.press('ControlOrMeta+A');

    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
    expect(selected).toContain(firstLine);
    expect(selected).toContain(lastLine);
    expect(selected).not.toContain(title);
    expect(selected).not.toContain(backgroundTitle);

    const backgroundRootIsInert = await notesPage.noteCard(backgroundTitle).evaluate((card) => {
      let root = card as HTMLElement;
      while (root.parentElement && root.parentElement !== document.body) root = root.parentElement;
      return root.inert;
    });
    expect(backgroundRootIsInert).toBe(true);
  });

  test('scrolling a long note preserves a selection spanning the full body', async ({ page }) => {
    const { account } = makeAccount();
    const title = `Scroll Selection ${Date.now()}`;
    const firstLine = 'SELECTION START';
    const lastLine = 'SELECTION END';
    const content = [firstLine, ...Array.from({ length: 100 }, (_, i) => `Selection line ${i + 1}`), lastLine]
      .map((line) => `<p>${line}</p>`)
      .join('');
    await seedNotes(account.address, [{ title, content }]);

    const notesPage = new NotesPage(page);
    await notesPage.signInDirectly(account.address);
    await notesPage.noteCard(title).click();
    await expect(page.getByTestId('note-modal')).toBeVisible();

    await page.getByTestId('tiptap-editor').evaluate((container) => {
      const paragraphs = container.querySelectorAll('.ProseMirror p');
      const firstText = paragraphs[0]?.firstChild;
      const lastText = paragraphs[paragraphs.length - 1]?.firstChild;
      if (!firstText || !lastText) throw new Error('Expected long note text');

      const range = document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(lastText, lastText.textContent?.length ?? 0);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const body = page.getByTestId('note-modal-body');
    await body.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await body.evaluate((element) => {
      element.scrollTop = 0;
    });

    const selectionState = await page.getByTestId('tiptap-editor').evaluate((editor) => {
      const selection = window.getSelection();
      return {
        text: selection?.toString() ?? '',
        anchorInsideEditor: selection?.anchorNode ? editor.contains(selection.anchorNode) : false,
        focusInsideEditor: selection?.focusNode ? editor.contains(selection.focusNode) : false,
      };
    });

    expect(selectionState.text).toContain(firstLine);
    expect(selectionState.text).toContain(lastLine);
    expect(selectionState.text).not.toContain(title);
    expect(selectionState.anchorInsideEditor).toBe(true);
    expect(selectionState.focusInsideEditor).toBe(true);
  });
});

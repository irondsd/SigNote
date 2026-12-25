import { test, expect, type Page } from '@playwright/test';
import { makeAccount } from '../utils/makeAccount';
import { createTestSession } from '../utils/createTestSession';
import { injectSession } from '../utils/injectSession';
import { seedNotes } from '../fixtures/seedNotes';
import { NotesPage } from '../pages/NotesPage';
import { clearSession } from '../utils/clearSession';
import { trpcMutationOf, trpcGet } from '../utils/trpc';
import { cancelDrag, cancelDragOverCard, waitForCardsAtRest, waitForDropTarget } from '../utils/drag';

test.describe.configure({ mode: 'parallel' });

// Perform a desktop drag up to, but not including, the mouseup: mousedown → 8px
// activation move → move to target → wait for dnd-kit to register the target.
// Set up patchDone BEFORE calling this so the waitForResponse is already listening.
const startDrag = async (page: Page, sourceTitle: string, targetTitle: string) => {
  const notesPage = new NotesPage(page);
  const notes: Array<{ _id: string; title: string }> = await (await trpcGet(page.request, 'notes.list')).json();
  const targetId = notes.find((note) => note.title === targetTitle)?._id;
  if (!targetId) throw new Error(`Note "${targetTitle}" not found`);
  await waitForCardsAtRest(page);
  const sourceBox = await notesPage.noteCard(sourceTitle).boundingBox();
  const targetBox = await notesPage.noteCard(targetTitle).boundingBox();
  if (!sourceBox || !targetBox) throw new Error('Card bounding box not found');
  const sx = sourceBox.x + sourceBox.width / 2;
  const sy = sourceBox.y + sourceBox.height / 2;
  const tx = targetBox.x + targetBox.width / 2;
  const ty = targetBox.y + targetBox.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 15, sy, { steps: 5 }); // cross 8px PointerSensor threshold
  await page.mouse.move(tx, ty, { steps: 20 });
  await waitForDropTarget(page, targetId);
  return { tx, ty };
};

const dragCard = async (page: Page, sourceTitle: string, targetTitle: string) => {
  const patchDone = page.waitForResponse(trpcMutationOf('notes.'));
  await startDrag(page, sourceTitle, targetTitle);
  await page.mouse.up();
  await patchDone;
};

const expectPreviewGridGeometry = async (page: Page) => {
  // Measure the final geometry, not the transform/height transition towards it.
  await waitForCardsAtRest(page);
  const rows = await page.getByTestId('card-grid').evaluate((grid) => {
    const boxes = Array.from(grid.children)
      .map((item) => {
        const visual = item.querySelector<HTMLElement>('[data-sortable-content]');
        const title = visual?.querySelector('h3')?.textContent ?? '';
        const rect = visual?.getBoundingClientRect();
        return rect ? { title, top: rect.top, left: rect.left, width: rect.width, height: rect.height } : null;
      })
      .filter((box): box is NonNullable<typeof box> => box != null)
      .sort((a, b) => a.top - b.top || a.left - b.left)
      .reduce<Array<Array<{ title: string; top: number; left: number; width: number; height: number }>>>(
        (grouped, box) => {
          const row = grouped.find((candidate) => Math.abs(candidate[0].top - box.top) < 1);
          if (row) row.push(box);
          else grouped.push([box]);
          return grouped;
        },
        [],
      );
    return boxes;
  });

  for (const row of rows) {
    const heights = row.map((box) => box.height);
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1);
  }
  for (let index = 1; index < rows.length; index++) {
    const previousBottom = rows[index - 1][0].top + rows[index - 1][0].height;
    expect(Math.abs(rows[index][0].top - previousBottom - 12)).toBeLessThan(1);
  }
};

// ─── Desktop Tests (3-column layout) ─────────────────────────────────────────

test.describe('desktop reorder', () => {
  test.use({ viewport: { width: 1200, height: 800 } });

  // ─── Test 1: Cross-row drag (mixed card heights) ──────────────────────────

  test('cross-row drag: note 5 to note 2 position (short row 1, tall row 2)', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `cr${Date.now()}`;
    const longContent = Array.from({ length: 10 }, (_, i) => `<p>paragraph ${i + 1}</p>`).join('');

    // Seed reversed so UI visual order is Note 1 … Note 6.
    // Positions: Note 6=1000, Note 5=2000, Note 4=3000, Note 3=4000, Note 2=5000, Note 1=6000
    await seedNotes(address, [
      { title: `${tag} Note 6`, content: longContent },
      { title: `${tag} Note 5`, content: longContent },
      { title: `${tag} Note 4`, content: longContent },
      { title: `${tag} Note 3`, content: '<p>123</p>' },
      { title: `${tag} Note 2`, content: '<p>123</p>' },
      { title: `${tag} Note 1`, content: '<p>123</p>' },
    ]);

    await clearSession(page);
    await page.reload();
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    // Confirm 3-column layout
    const cols = await page.locator('main').evaluate((el) => {
      const grid = el.querySelector('[class*="grid"]');
      return grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length : 0;
    });
    expect(cols).toBe(3);

    // Drag Note 5 (row 2, col 2) onto Note 2 (row 1, col 2)
    await dragCard(page, `${tag} Note 5`, `${tag} Note 2`);

    await expect(page.getByTestId('note-card').locator('h3')).toHaveText([
      `${tag} Note 1`,
      `${tag} Note 5`,
      `${tag} Note 2`,
      `${tag} Note 3`,
      `${tag} Note 4`,
      `${tag} Note 6`,
    ]);

    // Confirm server state (API returns notes sorted by position desc)
    const resp = await trpcGet(page.request, 'notes.list');
    const notes = await resp.json();
    const titles = notes.map((n: { title: string }) => n.title).filter((t: string) => t.startsWith(tag));
    expect(titles).toEqual([
      `${tag} Note 1`,
      `${tag} Note 5`,
      `${tag} Note 2`,
      `${tag} Note 3`,
      `${tag} Note 4`,
      `${tag} Note 6`,
    ]);
  });

  // ─── Test 2: Drag last card to first (9 equal notes) ─────────────────────

  test('drag last card to first position (9 equal notes)', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `last${Date.now()}`;

    // Seed reversed: i=0 → Note 9 (position 1000), i=8 → Note 1 (position 9000)
    // UI order (descending position): Note 1, Note 2, …, Note 9
    await seedNotes(
      address,
      Array.from({ length: 9 }, (_, i) => ({ title: `${tag} Note ${9 - i}` })),
    );

    await clearSession(page);
    await page.reload();
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    await dragCard(page, `${tag} Note 9`, `${tag} Note 1`);

    await expect(page.getByTestId('note-card').locator('h3')).toHaveText([
      `${tag} Note 9`,
      `${tag} Note 1`,
      `${tag} Note 2`,
      `${tag} Note 3`,
      `${tag} Note 4`,
      `${tag} Note 5`,
      `${tag} Note 6`,
      `${tag} Note 7`,
      `${tag} Note 8`,
    ]);
  });

  // ─── Test 3: Preview switches before drop (no drop, desktop) ─────────────

  test('drag preview: cards switch places before drop', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `prev${Date.now()}`;

    // Seed reversed: Note 3=1000, Note 2=2000, Note 1=3000
    // UI order: Note 1 (col 1), Note 2 (col 2), Note 3 (col 3)
    await seedNotes(address, [{ title: `${tag} Note 3` }, { title: `${tag} Note 2` }, { title: `${tag} Note 1` }]);

    await clearSession(page);
    await page.reload();
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    // Start dragging Note 2 toward Note 1 — do NOT release mouse
    await startDrag(page, `${tag} Note 2`, `${tag} Note 1`);

    // 1. The dragged card's wrapper has opacity 0.4 (placeholder ghost in place)
    const hasGhost = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some(
        (c) => (c.closest('[data-sortable-item]') as HTMLElement | null)?.style.opacity === '0.4',
      ),
    );
    expect(hasGhost).toBe(true);

    // 2. At least one card has a non-zero CSS transform (preview shift)
    const hasShift = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some((c) => {
        const t = (c.closest('[data-sortable-item]') as HTMLElement | null)?.style.transform;
        return t && t !== 'none' && !t.startsWith('translate3d(0px, 0px');
      }),
    );
    expect(hasShift).toBe(true);

    // 3. DragOverlay portal is present — a fixed-positioned ancestor wraps a note-card.
    // dnd-kit renders: body > portal-div > div[position:fixed] > card, so walk up from cards.
    const hasOverlay = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some((card) => {
        let el: Element | null = card;
        while (el && el !== document.body) {
          if ((el as HTMLElement).style?.position === 'fixed') return true;
          el = el.parentElement;
        }
        return false;
      }),
    );
    expect(hasOverlay).toBe(true);

    // Cleanup — release mouse (PATCH may or may not fire; we don't assert on order here)
    await page.mouse.up();
  });

  // ─── Test 4: Two sequential reorders ─────────────────────────────────────

  test('two sequential reorders: 1,2,3,4,5,6 → 1,3,2,4,5,6 → 3,1,2,4,5,6', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `seq${Date.now()}`;

    // Seed reversed: Note 6=1000 … Note 1=6000
    // UI order: Note 1, Note 2, Note 3, Note 4, Note 5, Note 6
    await seedNotes(
      address,
      Array.from({ length: 6 }, (_, i) => ({ title: `${tag} Note ${6 - i}` })),
    );

    await clearSession(page);
    await page.reload();
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    // First reorder: drag Note 3 → Note 2 position → order 1,3,2,4,5,6
    await dragCard(page, `${tag} Note 3`, `${tag} Note 2`);
    await expect(page.getByTestId('note-card').locator('h3')).toHaveText([
      `${tag} Note 1`,
      `${tag} Note 3`,
      `${tag} Note 2`,
      `${tag} Note 4`,
      `${tag} Note 5`,
      `${tag} Note 6`,
    ]);

    // Second reorder: drag Note 3 (now at index 1) → Note 1 (index 0) → order 3,1,2,4,5,6
    await dragCard(page, `${tag} Note 3`, `${tag} Note 1`);
    await expect(page.getByTestId('note-card').locator('h3')).toHaveText([
      `${tag} Note 3`,
      `${tag} Note 1`,
      `${tag} Note 2`,
      `${tag} Note 4`,
      `${tag} Note 5`,
      `${tag} Note 6`,
    ]);
  });

  test('releasing over the card after Escape does not open the note', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `esc${Date.now()}`;
    await seedNotes(address, [{ title: `${tag} Note 2` }, { title: `${tag} Note 1` }]);
    await clearSession(page);
    await page.reload();

    const card = notesPage.noteCard(`${tag} Note 1`);
    await expect(card).toBeVisible({ timeout: 10000 });
    await cancelDragOverCard(page, card);

    // Give a modal that should not open the time to do so.
    await page.waitForTimeout(500);
    await expect(page.getByTestId('edit-btn')).toHaveCount(0);

    // Only that release is ignored: the next click opens the note as usual.
    await card.click();
    await expect(page.getByTestId('edit-btn')).toBeVisible();
  });
});

test.describe('responsive drag preview geometry', () => {
  test('keeps every preview row aligned when short and tall cards cross rows', async ({ page }) => {
    const notesPage = new NotesPage(page);
    const { address } = await notesPage.signInDirectly();
    const tag = `geometry${Date.now()}`;
    const tallContent = Array.from({ length: 14 }, (_, i) => `<p>paragraph ${i + 1}</p>`).join('');

    await seedNotes(address, [
      ...Array.from({ length: 8 }, (_, index) => ({ title: `${tag} Note ${9 - index}`, content: '<p>short</p>' })),
      { title: `${tag} Note 1`, content: tallContent },
    ]);
    await clearSession(page);

    for (const { width, columns } of [
      { width: 700, columns: 2 },
      { width: 1200, columns: 3 },
      { width: 1700, columns: 4 },
    ]) {
      // Tall enough that every row is on screen: a press below the fold drags nothing.
      await page.setViewportSize({ width, height: 1400 });
      await page.reload();
      await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });
      expect(
        await page
          .getByTestId('card-grid')
          .evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length),
      ).toBe(columns);

      // A short singleton from the last row must grow to match the tall first row.
      await startDrag(page, `${tag} Note 9`, `${tag} Note 1`);
      await expectPreviewGridGeometry(page);
      await cancelDrag(page);

      // When the only tall card leaves, its old row must shrink around the
      // remaining short cards instead of retaining phantom stretched heights.
      await startDrag(page, `${tag} Note 1`, `${tag} Note 9`);
      await expectPreviewGridGeometry(page);
      await cancelDrag(page);
    }
  });
});

// ─── Mobile Tests ─────────────────────────────────────────────────────────────

test.describe('mobile reorder', () => {
  test.use({ viewport: { width: 400, height: 812 } });

  const setup = async (page: Page) => {
    const { account } = makeAccount();
    const token = await createTestSession(account.address);
    await injectSession(page, token);
    await page.goto('/');
    return { address: account.address };
  };

  // ─── Test 5: Tap + immediate drag scrolls window, does not reorder ────────

  test('tap + immediate drag does not activate reorder (no 200ms hold)', async ({ page }) => {
    const { address } = await setup(page);
    const tag = `mob5${Date.now()}`;

    // Seed reversed: Note 6=1000 … Note 1=6000 (enough notes to scroll)
    await seedNotes(
      address,
      Array.from({ length: 6 }, (_, i) => ({ title: `${tag} Note ${6 - i}` })),
    );

    await clearSession(page);
    await page.reload();

    const notesPage = new NotesPage(page);
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    let patchFired = false;
    page.on('request', (req) => {
      if (req.url().includes('/api/trpc/notes.') && req.method() === 'POST') patchFired = true;
    });

    const box = await notesPage.noteCard(`${tag} Note 1`).boundingBox();
    if (!box) throw new Error('Card not found');
    const sx = box.x + box.width / 2;
    const sy = box.y + box.height / 2;

    // Dispatch all three events synchronously (no 200ms gap) with >5px movement.
    // This exceeds the TouchSensor tolerance before the delay completes → no drag.
    await page.evaluate(
      ({ sx, sy }) => {
        const el = document.elementFromPoint(sx, sy)!;
        const mkT = (x: number, y: number) =>
          new Touch({
            identifier: 1,
            target: el,
            clientX: x,
            clientY: y,
            radiusX: 1,
            radiusY: 1,
            rotationAngle: 0,
            force: 1,
          });
        el.dispatchEvent(
          new TouchEvent('touchstart', {
            touches: [mkT(sx, sy)],
            changedTouches: [mkT(sx, sy)],
            bubbles: true,
            cancelable: true,
          }),
        );
        el.dispatchEvent(
          new TouchEvent('touchmove', {
            touches: [mkT(sx, sy + 30)],
            changedTouches: [mkT(sx, sy + 30)],
            bubbles: true,
            cancelable: true,
          }),
        );
        el.dispatchEvent(
          new TouchEvent('touchend', {
            touches: [],
            changedTouches: [mkT(sx, sy + 30)],
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      { sx, sy },
    );

    await page.waitForTimeout(500);
    expect(patchFired).toBe(false);
  });

  // ─── Test 6: Drag reorders cards on mobile ───────────────────────────────
  // Uses pointer events (PointerSensor is active alongside TouchSensor in BaseGrid).
  // Touch-specific activation delay is covered by test 5.

  test('drag reorders cards on mobile viewport', async ({ page }) => {
    const { address } = await setup(page);
    const tag = `mob6${Date.now()}`;

    // Seed reversed: Note 3=1000, Note 2=2000, Note 1=3000
    // UI order: Note 1, Note 2, Note 3
    await seedNotes(address, [{ title: `${tag} Note 3` }, { title: `${tag} Note 2` }, { title: `${tag} Note 1` }]);

    await clearSession(page);
    await page.reload();

    const notesPage = new NotesPage(page);
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    await dragCard(page, `${tag} Note 1`, `${tag} Note 2`);

    await expect(page.getByTestId('note-card').locator('h3')).toHaveText([
      `${tag} Note 2`,
      `${tag} Note 1`,
      `${tag} Note 3`,
    ]);
  });

  // ─── Test 7: Drag preview switches (no drop, mobile) ─────────────────────

  test('drag preview: cards switch places before drop on mobile', async ({ page }) => {
    const { address } = await setup(page);
    const tag = `mob7${Date.now()}`;

    // Seed reversed: Note 3=1000, Note 2=2000, Note 1=3000
    // UI order: Note 1, Note 2, Note 3
    await seedNotes(address, [{ title: `${tag} Note 3` }, { title: `${tag} Note 2` }, { title: `${tag} Note 1` }]);

    await clearSession(page);
    await page.reload();

    const notesPage = new NotesPage(page);
    await expect(notesPage.noteCard(`${tag} Note 1`)).toBeVisible({ timeout: 10000 });

    // Start dragging Note 1 toward Note 2 — do NOT release
    await startDrag(page, `${tag} Note 1`, `${tag} Note 2`);

    // 1. Dragged card's wrapper has opacity 0.4 (placeholder ghost in place)
    const hasGhost = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some(
        (c) => (c.closest('[data-sortable-item]') as HTMLElement | null)?.style.opacity === '0.4',
      ),
    );
    expect(hasGhost).toBe(true);

    // 2. At least one card has a non-zero CSS transform (preview shift)
    const hasShift = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some((c) => {
        const t = (c.closest('[data-sortable-item]') as HTMLElement | null)?.style.transform;
        return t && t !== 'none' && !t.startsWith('translate3d(0px, 0px');
      }),
    );
    expect(hasShift).toBe(true);

    // 3. DragOverlay portal present — fixed-positioned ancestor wraps a note-card
    const hasOverlay = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="note-card"]')).some((card) => {
        let el: Element | null = card;
        while (el && el !== document.body) {
          if ((el as HTMLElement).style?.position === 'fixed') return true;
          el = el.parentElement;
        }
        return false;
      }),
    );
    expect(hasOverlay).toBe(true);

    // Cleanup — release mouse to reset dnd-kit state
    await page.mouse.up();
  });
});

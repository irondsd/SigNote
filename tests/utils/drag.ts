import { expect, type Locator, type Page } from '@playwright/test';

/** A previous drop may still be sliding cards into place; measure them at rest. */
export async function waitForCardsAtRest(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page
        .locator('[data-sortable-item], [data-sortable-content]')
        .evaluateAll((items) => items.reduce((moving, item) => moving + item.getAnimations().length, 0)),
    )
    .toBe(0);
}

/**
 * Waits until the card being dragged has a drop target, so releasing is safe.
 *
 * dnd-kit commits the target in a React effect after the last move, and a
 * release before that drops on the previous one. It announces the target in the
 * same commit, so its live region says when. Without `targetId`, any card other
 * than the dragged one will do.
 */
export async function waitForDropTarget(page: Page, targetId?: string): Promise<void> {
  await expect(page.locator('[id^="DndLiveRegion"]')).toHaveText(
    targetId
      ? new RegExp(`was moved over droppable area ${targetId}\\.`)
      : /Draggable item (\S+) was moved over droppable area (?!\1\.)/,
  );
}

/** Presses Escape mid-drag and waits for the cancel to land. The button stays down. */
export async function pressEscapeToCancel(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.locator('[id^="DndLiveRegion"]')).toHaveText(/^Dragging was cancelled\./);
}

/**
 * Abandons the drag in progress without dropping or clicking anything: the
 * release happens away from the cards, so specs about something else don't
 * depend on how the app treats a release over one.
 */
export async function cancelDrag(page: Page): Promise<void> {
  await pressEscapeToCancel(page);
  await page.mouse.move(1, 1);
  await page.mouse.up();
}

/**
 * Picks a card up, cancels with Escape and lets go over the card itself, which
 * the browser reports as a click on it. The hold outlasts the 50ms for which
 * dnd-kit swallows that click by itself, as any real release does.
 */
export async function cancelDragOverCard(page: Page, card: Locator): Promise<void> {
  await waitForCardsAtRest(page);
  const box = await card.boundingBox();
  if (!box) throw new Error('Card bounding box not found');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 15, y, { steps: 5 });
  await expect(page.locator('body')).toHaveAttribute('data-dragging', 'true');
  await pressEscapeToCancel(page);
  await page.waitForTimeout(150);
  await page.mouse.up();
}

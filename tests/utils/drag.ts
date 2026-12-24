import { expect, type Page } from '@playwright/test';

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

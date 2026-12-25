/**
 * Ignores the click made by letting go of a drag that was cancelled.
 *
 * Escape ends a drag while the button is still down, and the release that
 * follows is a click like any other to the browser: over the dragged card it
 * would open the note or copy the code. dnd-kit swallows clicks for 50ms after
 * a cancel, which is sooner than anyone lets go.
 *
 * A release needn't produce a click, so the next press ends the wait too: from
 * then on a click belongs to that press. Clicks without a pointer (the keyboard,
 * assistive technology) have a `detail` of 0 and always go through.
 */
export function ignoreReleaseClick(): void {
  const stop = () => {
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('pointerdown', stop, true);
  };
  const onClick = (event: MouseEvent) => {
    if (event.detail === 0) return;
    stop();
    event.stopPropagation();
    event.preventDefault();
  };

  window.addEventListener('click', onClick, true);
  window.addEventListener('pointerdown', stop, true);
}

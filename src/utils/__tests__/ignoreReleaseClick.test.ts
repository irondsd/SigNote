/** @jest-environment jsdom */
import { ignoreReleaseClick } from '../ignoreReleaseClick';

const onClick = jest.fn();
let card: HTMLElement;

const pointerClick = () => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
const press = () => card.dispatchEvent(new Event('pointerdown', { bubbles: true }));

beforeEach(() => {
  card = document.body.appendChild(document.createElement('div'));
  card.addEventListener('click', onClick);
});

afterEach(() => {
  press(); // drops listeners a test left waiting
  card.remove();
  onClick.mockClear();
});

it('ignores the release click, and only that one', () => {
  ignoreReleaseClick();
  pointerClick();
  expect(onClick).not.toHaveBeenCalled();
  pointerClick();
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('lets the next press click when the release made no click', () => {
  ignoreReleaseClick();
  press();
  pointerClick();
  expect(onClick).toHaveBeenCalledTimes(1);
});

it('lets a click without a pointer through and keeps waiting for the release', () => {
  ignoreReleaseClick();
  card.click();
  expect(onClick).toHaveBeenCalledTimes(1);
  pointerClick();
  expect(onClick).toHaveBeenCalledTimes(1);
});

/** @jest-environment jsdom */
import { toast } from 'sonner';

import { openNoteRequest, requestOpenNote } from '@/lib/openNote';
import { REVIEW_CHANGES_EVENT, tellUser } from '../notices';
import type { Answer, PendingOp, Row } from '../types';

jest.mock('@/lib/analytics', () => ({ capture: jest.fn() }));
jest.mock('sonner', () => ({ toast: { info: jest.fn(), warning: jest.fn() } }));
const info = toast.info as unknown as jest.Mock;
const warning = toast.warning as unknown as jest.Mock;

beforeEach(() => {
  info.mockReset();
  warning.mockReset();
  requestOpenNote(null);
});

const answered = (kind: string, answer: Partial<Answer>) =>
  tellUser({
    type: 'answered',
    tier: 'notes',
    noteId: 'n',
    op: { kind, text: { title: 'Mine' } } as unknown as PendingOp,
    answer: { outcome: 'applied', reason: null, versionId: null, note: { title: 'Groceries' } as Row, ...answer },
  });

it('says nothing when all went as expected', () => {
  answered('content', {});
  answered('delete', {});
  answered('color', { outcome: 'gone', reason: 'expired', note: null });
  answered('delete', { outcome: 'gone', reason: 'deleted', note: null });
  tellUser({ type: 'caughtUp' });
  expect(info).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
});

it.each([
  ['won', 'Your version is newer. The other one is in the version history.'],
  ['lost', 'The other version is newer. Yours is in the version history.'],
] as const)('names the note and where the other text is: %s', (outcome, description) => {
  answered('content', { outcome });
  const [title, options] = info.mock.calls[0];
  expect(title).toBe('“Groceries” was also edited on another device');
  expect(options.description).toBe(description);
  options.action.onClick();
  expect(openNoteRequest()).toEqual({ tier: 'notes', id: 'n', history: true });
});

it('says that a deletion lost to an edit', () => {
  answered('delete', { outcome: 'lost' });
  expect(info.mock.calls[0][0]).toBe('“Groceries” was not deleted');
});

it('says that a deletion did not know of an edit in another tab', () => {
  tellUser({ type: 'notDeleted', tier: 'notes', noteId: 'n', title: 'Groceries' });
  expect(info.mock.calls[0][0]).toBe('“Groceries” was not deleted');
});

it('says that an edit went with its note', () => {
  answered('content', { outcome: 'gone', reason: 'expired', note: null });
  expect(info.mock.calls[0][0]).toBe('“Mine” has self-destructed');
});

it('leads to what could not be saved', () => {
  tellUser({ type: 'blocked', tier: 'notes', noteId: 'n', problem: { reason: 'refused' } });
  const review = jest.fn();
  window.addEventListener(REVIEW_CHANGES_EVENT, review, { once: true });
  warning.mock.calls[0][1].action.onClick();
  expect(review).toHaveBeenCalled();
});

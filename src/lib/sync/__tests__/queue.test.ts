import { applyOps } from '../applyPending';
import {
  addOp,
  block,
  createAsEdit,
  discard,
  markSent,
  overlooks,
  settle,
  supersede,
  unblock,
  type NewOp,
} from '../queue';
import type { Answer, Change, NoteQueue, Row } from '../types';

const AT = '2026-01-05T10:00:00.000Z';

const row = (patch: Partial<Row> = {}): Row => ({
  _id: 'n1',
  title: 'title',
  content: 'text',
  archived: false,
  deletedAt: null,
  position: 1024,
  createdAt: AT,
  updatedAt: AT,
  color: null,
  pattern: null,
  pinned: false,
  expiresAt: null,
  burnAfterReading: false,
  snoozedUntil: null,
  tags: [],
  rev: 5,
  contentRev: 5,
  ...patch,
});

const empty = (confirmed: Row | null = row()): NoteQueue => ({
  userId: 'u1',
  tier: 'notes',
  noteId: 'n1',
  confirmed,
  ops: [],
});

let ids = 0;
const newId = () => `new${++ids}`;
beforeEach(() => {
  ids = 0;
});

const add = (queue: NoteQueue, id: string, change: Change, from?: NewOp['from']) =>
  addOp(queue, { change, id, editedAt: AT, from });
const body = (ciphertext: string) => ({ alg: 'A256GCM' as const, iv: 'iv', ciphertext });
const edit = (content: string): Change => ({ kind: 'content', text: { content } });
const creation: Change = {
  kind: 'create',
  note: { title: 'title', content: 'text', color: null, pattern: null, tags: [], position: 2048 },
};
const brief = (queue: NoteQueue) => queue.ops.map(({ id, kind, state, base }) => ({ id, kind, state, base }));
const answer = (patch: Partial<Answer> = {}): Answer => ({
  outcome: 'applied',
  reason: null,
  versionId: null,
  note: row({ rev: 6 }),
  ...patch,
});

describe('going back to a version', () => {
  const back: Change = { kind: 'content', text: { content: 'old' }, keepReplaced: true };

  it('leaves the text it replaces in the queue, so that it gets into the history', () => {
    let queue = add(empty(), 'a', edit('mine'), { contentRev: 5 });
    queue = add(queue, 'b', back, { contentRev: 5, textOp: 'a' });
    expect(brief(queue)).toMatchObject([
      { id: 'a', base: 5 },
      { id: 'b', base: { after: 'a' } },
    ]);
  });

  it('does the same with a note that has not been sent', () => {
    const queue = add(add(empty(null), 'a', creation), 'b', back, { textOp: 'a' });
    expect(brief(queue)).toMatchObject([{ kind: 'create' }, { kind: 'content', base: { after: 'a' } }]);
  });

  it('still keeps the replaced text when what it brought back is edited at once', () => {
    const queue = add(add(empty(), 'a', back, { contentRev: 5 }), 'b', edit('new'), { textOp: 'a' });
    expect(queue.ops).toMatchObject([{ id: 'b', text: { content: 'new' }, keepReplaced: true, base: 5 }]);
  });
});

describe('adding a change', () => {
  it('a newer edit from the same editor replaces the waiting one and keeps its base', () => {
    let queue = add(empty(), 'a', { kind: 'content', text: { title: 'new title', content: 'one' } }, { contentRev: 5 });
    queue = add(queue, 'b', edit('two'), { contentRev: 5, textOp: 'a' });
    expect(brief(queue)).toEqual([{ id: 'b', kind: 'content', state: 'queued', base: 5 }]);
    expect(queue.ops[0]).toMatchObject({ order: 'a', text: { title: 'new title', content: 'two' } });
  });

  it('an edit from another tab does not replace what it has not seen', () => {
    let queue = add(empty(), 'a', edit('one'), { contentRev: 5 });
    queue = add(queue, 'b', edit('two'), { contentRev: 5 });
    expect(brief(queue)).toMatchObject([
      { id: 'a', base: 5 },
      { id: 'b', base: 5 },
    ]);
  });

  it('leaves alone what was sent, and builds on it', () => {
    let queue = markSent(add(empty(), 'a', edit('one'), { contentRev: 5 }), 'a');
    queue = add(queue, 'b', edit('two'), { contentRev: 5, textOp: 'a' });
    queue = add(queue, 'c', edit('three'), { contentRev: 5, textOp: 'b' });
    expect(brief(queue)).toEqual([
      { id: 'a', kind: 'content', state: 'sent', base: 5 },
      { id: 'c', kind: 'content', state: 'queued', base: { after: 'a' } },
    ]);
  });

  it('an editor open since before the answer builds on what its text became', () => {
    const queue = addOp(
      empty(),
      { change: edit('two'), id: 'b', editedAt: AT, from: { contentRev: 5, textOp: 'a' } },
      (id) => (id === 'a' ? 8 : undefined),
    );
    expect(queue.ops[0].base).toBe(8);
  });

  it('without knowing the base it is left to the server to compare', () => {
    expect(add(empty(), 'a', edit('one')).ops[0].base).toBe(0);
  });

  it('changes to a note not created yet become part of its creation', () => {
    let queue = add(empty(null), 'a', creation);
    queue = add(queue, 'b', { kind: 'color', color: 'red' });
    queue = add(queue, 'c', { kind: 'tags', tags: ['t'] });
    queue = add(queue, 'd', edit('two'), { textOp: 'a' });
    queue = add(queue, 'e', { kind: 'archived', archived: true });
    expect(brief(queue)).toMatchObject([
      { id: 'd', kind: 'create' },
      { id: 'e', kind: 'archived' },
    ]);
    expect(queue.ops[0]).toMatchObject({
      order: 'a',
      note: { title: 'title', content: 'two', color: 'red', tags: ['t'] },
    });
  });

  it('a note created and deleted before it was sent leaves nothing', () => {
    let queue = add(empty(null), 'a', creation);
    queue = add(queue, 'b', { kind: 'archived', archived: true });
    expect(add(queue, 'c', { kind: 'delete' }, { textOp: 'a' }).ops).toEqual([]);
  });

  describe('a new note is not deleted with a text the deletion has not seen', () => {
    const remove: Change = { kind: 'delete' };

    it('written into the creation', () => {
      const queue = add(add(empty(null), 'a', creation), 'b', edit('unseen'), { textOp: 'a' });
      expect(add(queue, 'c', remove, { textOp: 'a' })).toBe(queue);
      expect(overlooks(queue, { textOp: 'a' })).toBe(true);
      expect(add(queue, 'c', remove, { textOp: 'b' }).ops).toEqual([]);
    });

    it('waiting behind it', () => {
      const back: Change = { kind: 'content', text: { content: 'unseen' }, keepReplaced: true };
      const queue = add(add(empty(null), 'a', creation), 'b', back, { textOp: 'a' });
      expect(add(queue, 'c', remove, { textOp: 'a' })).toBe(queue);
      // The later text was made from the earlier one, so whoever saw it knows both.
      expect(add(queue, 'c', remove, { textOp: 'b' }).ops).toEqual([]);
    });

    it('that another tab wrote without knowing of it', () => {
      let queue = add(add(empty(null), 'a', creation), 'b', edit('one'), { textOp: 'a' });
      queue = add(queue, 'c', edit('two'), { textOp: 'a' });
      expect(brief(queue)).toMatchObject([{ id: 'b' }, { id: 'c' }]);
      for (const textOp of ['b', 'c']) expect(add(queue, 'd', remove, { textOp })).toBe(queue);
    });

    it('nor if its creation was refused', () => {
      let queue = add(add(empty(null), 'a', creation), 'b', edit('unseen'), { textOp: 'a' });
      queue = block(queue, 'b', { reason: 'refused' });
      expect(add(queue, 'c', remove, { textOp: 'a' })).toBe(queue);
    });
  });

  it('but not if the creation was sent', () => {
    const queue = add(markSent(add(empty(null), 'a', creation), 'a'), 'b', { kind: 'delete' }, { textOp: 'a' });
    expect(brief(queue)).toMatchObject([
      { id: 'a', kind: 'create' },
      { id: 'b', kind: 'delete', base: { after: 'a' } },
    ]);
  });

  it('undoing a deletion that was not sent leaves nothing, and otherwise restores', () => {
    const deleted = add(empty(), 'a', { kind: 'delete' }, { contentRev: 5 });
    expect(add(deleted, 'b', { kind: 'restore' }).ops).toEqual([]);
    const sent = add(markSent(deleted, 'a'), 'b', { kind: 'restore' });
    expect(brief(sent)).toMatchObject([{ kind: 'delete' }, { kind: 'restore' }]);
    expect(brief(add(sent, 'c', { kind: 'delete' }, { contentRev: 5 }))).toMatchObject([{ id: 'a', kind: 'delete' }]);
  });

  it('an edit is not moved across a deletion', () => {
    let queue = add(empty(), 'a', edit('one'), { contentRev: 5 });
    queue = add(queue, 'b', { kind: 'delete' }, { contentRev: 5, textOp: 'a' });
    queue = add(queue, 'c', edit('two'), { contentRev: 5, textOp: 'a' });
    expect(brief(queue)).toMatchObject([{ id: 'a' }, { id: 'b' }, { id: 'c', base: { after: 'a' } }]);
  });

  it.each<[Change, Change, object]>([
    [{ kind: 'color', color: 'red' }, { kind: 'color', color: null }, { color: null }],
    [{ kind: 'pattern', pattern: 'dots' }, { kind: 'pattern', pattern: 'grid' }, { pattern: 'grid' }],
    [{ kind: 'tags', tags: ['a'] }, { kind: 'tags', tags: [] }, { tags: [] }],
    [{ kind: 'position', position: 1 }, { kind: 'position', position: 2 }, { position: 2 }],
    [{ kind: 'archived', archived: true }, { kind: 'snooze', until: null }, { kind: 'snooze' }],
    [{ kind: 'snooze', until: AT }, { kind: 'archived', archived: false }, { kind: 'archived' }],
    [
      { kind: 'meta', meta: { pinned: true } },
      { kind: 'meta', meta: { expiresAt: AT, burnAfterReading: false } },
      { meta: { pinned: true, expiresAt: AT, burnAfterReading: false } },
    ],
  ])('the later of two such changes is enough: %j, %j', (first, second, expected) => {
    const queue = add(add(add(empty(), 'a', first), 'x', edit('text')), 'b', second);
    expect(queue.ops).toHaveLength(2);
    expect(queue.ops[1]).toMatchObject({ id: 'b', order: 'a', ...expected });
    // Once sent it stays.
    expect(add(markSent(add(empty(), 'a', first), 'a'), 'b', second).ops).toHaveLength(2);
  });

  it('adding the same change twice adds it once', () => {
    const queue = add(empty(), 'a', edit('one'));
    expect(add(queue, 'a', edit('one'))).toBe(queue);
  });

  it('a new text takes the place of a refused one', () => {
    const refused = block(add(empty(), 'a', edit('one'), { contentRev: 5 }), 'a', { reason: 'refused' });
    const queue = add(refused, 'b', edit('two'), { contentRev: 5, textOp: 'a' });
    expect(queue.ops).toMatchObject([{ id: 'b', state: 'queued', base: 5 }]);
    expect(queue.ops[0].problem).toBeUndefined();
  });

  it('deleting a note does not drop a refused text the deletion has not seen', () => {
    const refused = block(add(empty(), 'a', edit('unseen'), { contentRev: 5 }), 'a', { reason: 'refused' });
    expect(add(refused, 'b', { kind: 'delete' }, { contentRev: 5 })).toBe(refused);
  });

  it('deleting a note drops what was refused about it', () => {
    const refused = block(add(empty(), 'a', edit('one'), { contentRev: 5 }), 'a', { reason: 'refused' });
    const queue = add(refused, 'b', { kind: 'delete' }, { contentRev: 5, textOp: 'a' });
    expect(brief(queue)).toMatchObject([{ kind: 'delete', base: 5 }]);
  });
});

describe('an answer', () => {
  const twoEdits = () => {
    const queue = markSent(add(empty(), 'a', edit('one'), { contentRev: 5 }), 'a');
    return add(queue, 'b', edit('two'), { contentRev: 5, textOp: 'a' });
  };

  it('is what the next edit is based on', () => {
    const { queue, landed } = settle(
      twoEdits(),
      'a',
      answer({ note: row({ content: 'one', rev: 7, contentRev: 7 }) }),
      newId,
    );
    expect(landed).toBe(7);
    expect(brief(queue)).toEqual([{ id: 'b', kind: 'content', state: 'queued', base: 7 }]);
    expect(queue.confirmed?.contentRev).toBe(7);
  });

  it.each([
    ['lost to a later edit', 'lost' as const],
    ['changed again after an answer that never came', 'applied' as const],
  ])('does not hide a text from the user that they have not seen: %s', (_name, outcome) => {
    const { queue, landed } = settle(
      twoEdits(),
      'a',
      answer({ outcome, note: row({ content: 'theirs', rev: 9, contentRev: 9 }) }),
      newId,
    );
    expect(landed).toBe(5);
    expect(queue.ops[0].base).toBe(5);
  });

  it('to something no longer in the queue changes nothing', () => {
    const queue = twoEdits();
    expect(settle(queue, 'zzz', answer(), newId).queue).toBe(queue);
  });
});

describe('the note is gone', () => {
  const gone = (reason: Answer['reason']) => answer({ outcome: 'gone', reason, note: null });
  const settleGone = (queue: NoteQueue, reason: Answer['reason']) =>
    settle(markSent(queue, queue.ops[0].id), queue.ops[0].id, gone(reason), newId).queue;

  it('a mere change of colour is dropped', () => {
    expect(settleGone(add(empty(), 'a', { kind: 'color', color: 'red' }), 'deleted').ops).toEqual([]);
  });

  it('an edit creates it again with everything it had', () => {
    const confirmed = row({ tags: ['t'], pinned: true, archived: true });
    let queue = add(empty(confirmed), 'a', { kind: 'color', color: 'red' });
    queue = add(queue, 'b', edit('mine'), { contentRev: 5 });
    const before = applyOps(queue.confirmed, queue.ops, 'n1');
    const { confirmed: known, ops } = settleGone(queue, 'deleted');
    expect(known).toBeNull();
    expect(ops.map(({ kind }) => kind)).toEqual(['create', 'archived', 'meta']);
    expect(ops[0]).toMatchObject({ note: { title: 'title', content: 'mine', color: 'red', tags: ['t'] } });
    const { rev: _rev, contentRev: _contentRev, textOp: _textOp, ...expected } = before!;
    expect(applyOps(null, ops, 'n1')).toMatchObject(expected);
  });

  it('nothing brings back what destroyed itself', () => {
    expect(settleGone(add(empty(), 'a', edit('mine')), 'expired').ops).toEqual([]);
  });

  it('nor a note that was deleted here in the end', () => {
    const queue = add(add(empty(), 'a', edit('mine')), 'b', { kind: 'delete' }, { textOp: 'a' });
    expect(settleGone(queue, 'deleted').ops).toEqual([]);
  });

  it('but a text that the deletion had not seen creates it again', () => {
    let queue = add(empty(), 'a', edit('unseen'), { contentRev: 5 });
    queue = add(queue, 'b', { kind: 'delete' }, { contentRev: 5 });
    expect(settleGone(queue, 'deleted').ops).toMatchObject([{ kind: 'create', note: { content: 'unseen' } }]);
    expect(settleGone(queue, 'expired').ops).toEqual([]);
  });

  it.each([
    ['moved', 'moved'],
    ['unknown', 'erased'],
  ] as const)('%s: the text waits for the user', (reason, problem) => {
    const queue = settleGone(add(add(empty(), 'a', edit('mine')), 'b', { kind: 'color', color: 'red' }), reason);
    expect(queue.ops).toMatchObject([
      { kind: 'content', state: 'blocked', problem: { reason: problem }, text: { title: 'title', content: 'mine' } },
    ]);
  });

  it('an edit made after a deletion, in another tab, counts', () => {
    let queue = add(empty(), 'a', { kind: 'delete' }, { contentRev: 5 });
    queue = add(queue, 'b', edit('mine'), { contentRev: 5 });
    expect(settleGone(queue, 'moved').ops).toMatchObject([{ state: 'blocked', text: { content: 'mine' } }]);
  });

  it.each([null, row({ encryptedBody: body('before') })])(
    'the same if its keys have been replaced since, whether or not the note is known here',
    (confirmed) => {
      const secret: NoteQueue = { ...empty(confirmed), tier: 'secrets', generation: 0 };
      let queue = add(secret, 'a', { kind: 'delete' }, { contentRev: 5 });
      queue = add(queue, 'b', { kind: 'content', text: { encryptedBody: body('mine') } }, { contentRev: 5 });
      const { ops } = settleGone(supersede(queue, 1), 'deleted');
      expect(ops).toMatchObject([{ kind: 'create', state: 'blocked', problem: { reason: 'outdated', generation: 0 } }]);
      expect(ops[0]).toMatchObject({ note: { encryptedBody: body('mine') } });
    },
  );

  it.each(['deleted', 'moved'] as const)('%s: the texts of two tabs are both kept', (reason) => {
    let queue = add(empty(), 'a', edit('mine'), { contentRev: 5 });
    queue = add(queue, 'b', edit('from the other tab'), { contentRev: 5 });
    const { ops } = settleGone(queue, reason);
    expect(
      ops.map((op) => (op.kind === 'create' ? op.note.content : op.kind === 'content' && op.text.content)),
    ).toEqual(['mine', 'from the other tab']);
  });

  it('a note the server never had is created after an undo', () => {
    const neverSent = row({ rev: undefined, contentRev: undefined });
    const queue = settleGone(add(empty(neverSent), 'a', { kind: 'restore' }), 'unknown');
    expect(queue.ops).toMatchObject([{ kind: 'create', note: { content: 'text' } }]);
  });

  it('a text whose note this device knows nothing about is kept as well', () => {
    const queue = settleGone(add(empty(null), 'a', edit('mine')), 'deleted');
    expect(queue.ops).toMatchObject([{ kind: 'create', note: { title: '', content: 'mine' } }]);
  });
});

it('a creation that finds its note there becomes an edit of it', () => {
  let queue = add(empty(null), 'a', { ...creation, note: { ...creation.note, color: 'red', tags: ['t'] } } as Change);
  queue = markSent(queue, 'a');
  queue = add(queue, 'b', edit('two'), { textOp: 'a' });
  const result = createAsEdit(queue, 'a', newId);
  expect(brief(result)).toEqual([
    { id: 'new1', kind: 'content', state: 'queued', base: 0 },
    { id: 'new2', kind: 'color', state: 'queued', base: undefined },
    { id: 'new3', kind: 'tags', state: 'queued', base: undefined },
    { id: 'b', kind: 'content', state: 'queued', base: { after: 'new1' } },
  ]);
});

describe('a blocked change', () => {
  const blocked = () => {
    const queue = block(add(empty(), 'a', edit('one'), { contentRev: 5 }), 'a', { reason: 'refused' });
    return add(queue, 'b', { kind: 'color', color: 'red' });
  };
  it('can be tried again', () => {
    expect(unblock(blocked(), 'a').ops[0]).toMatchObject({ state: 'queued', problem: undefined });
  });
  it('can be given up without the rest', () => {
    expect(brief(discard(blocked(), 'a'))).toMatchObject([{ id: 'b' }]);
  });
  it('takes everything with it if it is the creation', () => {
    const queue = add(markSent(add(empty(null), 'a', creation), 'a'), 'b', { kind: 'archived', archived: true });
    expect(discard(queue, 'a').ops).toEqual([]);
  });
});

import type { OtpCachedRecord } from '@/lib/otpStore';
import {
  addOtpChange,
  isSameAfterKeyChange,
  layOtpChanges,
  nextStep,
  OUTDATED,
  type OtpChange,
  type OtpInput,
} from '../changes';

const payload = (iv: string) => ({ alg: 'A256GCM' as const, iv, ciphertext: 'c' });
const record = (over: Partial<OtpCachedRecord> = {}): OtpCachedRecord => ({
  userId: 'me',
  id: 'a',
  payload: payload('theirs'),
  payloadVersion: 1,
  position: 1,
  revision: 3,
  archived: false,
  color: null,
  pattern: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
  ...over,
});
const gone = record({ payload: null, deletedAt: '2026-01-02T00:00:00.000Z' });

/** What waits after the inputs, made to `base`. */
const after = (inputs: OtpInput[], base: OtpCachedRecord | null = record(), from?: OtpChange) =>
  inputs.reduce<OtpChange | undefined>(
    (waiting, input) => addOtpChange(waiting, input, { userId: 'me', id: 'a', base, keys: 'p:0' }) ?? undefined,
    from,
  );
const edit = (iv: string): OtpInput => ({ kind: 'update', fields: { payload: payload(iv) } });
const create: OtpInput = { kind: 'create', fields: { payload: payload('new'), position: 5 } };
const paint: OtpInput = { kind: 'update', fields: { color: 'teal' } };
const remove: OtpInput = { kind: 'delete' };

describe('what waits for a record', () => {
  it('is the last value of each field', () => {
    expect(after([paint, edit('1'), edit('2')])?.fields).toEqual({ color: 'teal', payload: payload('2') });
  });

  it('stays a new record until the server has it', () => {
    expect(after([create, paint], null)).toMatchObject({ kind: 'create', fields: { color: 'teal', position: 5 } });
  });

  it('is nothing for a record that came and went here', () => {
    expect(after([create, remove], null)).toBeUndefined();
  });

  it('is a deletion if the new record may have arrived', () => {
    const sent = { ...after([create], null)!, sent: ['new'] };
    expect(after([remove], null, sent)).toMatchObject({ kind: 'delete', fields: {}, sent: ['new'] });
  });

  it('is based on the record as it was shown', () => {
    const newer = record({ payload: payload('newer'), revision: 4 });
    // Its own payload was not on screen while only the colour was waiting.
    expect(after([edit('1')], newer, after([paint]))?.base).toBe(newer);
    expect(after([edit('2')], newer, after([edit('1')]))?.base).toEqual(record());
  });

  it('gets another try with a payload of current keys only', () => {
    const outdated = { ...after([edit('1')])!, problem: OUTDATED };
    expect(after([paint], record(), outdated)?.problem).toBe(OUTDATED);
    expect(after([edit('2')], record(), outdated)?.problem).toBeUndefined();
  });
});

describe('a deletion', () => {
  const later = record({ payload: payload('later'), revision: 9 });
  const removeUnder = (keys: string, waiting?: OtpChange) =>
    addOtpChange(waiting, remove, { userId: 'me', id: 'a', base: later, keys });

  it('is of the record shown when that has replaced a payload nobody can open', () => {
    expect(removeUnder('p:1', after([edit('1')]))).toMatchObject({ base: later, keys: 'p:1' });
    expect(removeUnder('p:1', after([paint]))).toMatchObject({ base: later, keys: 'p:1' });
  });

  it('is of what its own payload was made to otherwise', () => {
    expect(removeUnder('p:0', after([edit('1')]))).toMatchObject({ base: record(), keys: 'p:0' });
  });
});

describe('after a key change', () => {
  const change = (keys: string, base: OtpCachedRecord | null = record()) => ({ base, keys });

  it('a record is the same if nothing but the key changes raised its revision', () => {
    expect(isSameAfterKeyChange(change('p:0'), record({ revision: 4 }), 'p:1')).toBe(true);
    expect(isSameAfterKeyChange(change('p:0'), record({ revision: 5 }), 'p:2')).toBe(true);
    expect(isSameAfterKeyChange(change('p:0'), record({ revision: 5 }), 'p:1')).toBe(false);
    expect(isSameAfterKeyChange(change('p:0'), record({ revision: 3 }), 'p:1')).toBe(false);
  });

  it('nothing is the same under another profile, or if it is not known', () => {
    expect(isSameAfterKeyChange(change('q:0'), record({ revision: 4 }), 'p:1')).toBe(false);
    expect(isSameAfterKeyChange(change('p:0', null), record({ revision: 4 }), 'p:1')).toBe(false);
    expect(isSameAfterKeyChange(change('p:0'), undefined, 'p:1')).toBe(false);
  });
});

describe('the next step', () => {
  const step = (change: OtpChange | undefined, server: OtpCachedRecord | undefined) => nextStep(change!, server);

  it('sends only what the server does not have', () => {
    const change = after([edit('1'), paint]);
    expect(step(change, record())).toMatchObject({ do: 'update', fields: { color: 'teal', payload: payload('1') } });
    expect(step(change, record({ payload: payload('1') }))).toEqual({
      do: 'update',
      revision: 3,
      fields: { color: 'teal' },
    });
    expect(step(change, record({ payload: payload('1'), color: 'teal' }))).toEqual({ do: 'done' });
  });

  it('merges a change of looks with an edit made elsewhere', () => {
    expect(step(after([paint]), record({ payload: payload('other') }))).toMatchObject({ do: 'update' });
  });

  it('keeps both if the credential itself was changed elsewhere', () => {
    expect(step(after([edit('1')]), record({ payload: payload('other') }))).toEqual({ do: 'copy' });
  });

  it('takes an earlier state of its own for what it is', () => {
    const change = { ...after([edit('1'), edit('2')])!, sent: ['1'] };
    expect(step(change, record({ payload: payload('1') }))).toMatchObject({ do: 'update' });
  });

  it('keeps an edited credential that was deleted elsewhere, but not a change of looks', () => {
    for (const server of [gone, undefined]) {
      expect(step(after([edit('1')]), server)).toEqual({ do: 'copy' });
      expect(step(after([paint]), server)).toEqual({ do: 'drop', because: 'gone' });
    }
  });

  it('does not bring back a new record that was seen and deleted elsewhere', () => {
    const arrived = { ...after([create], null)!, sent: ['new'] };
    expect(step(arrived, gone)).toEqual({ do: 'drop', because: 'gone' });
    // The edit after it may never have got there.
    const edited = { ...after([edit('1')], null, arrived)!, sent: ['new', '1'] };
    expect(step(edited, gone)).toEqual({ do: 'copy' });
  });

  it('deletes only what the user saw', () => {
    expect(step(after([remove]), record())).toEqual({ do: 'delete', revision: 3 });
    expect(step(after([remove]), record({ payload: payload('other') }))).toEqual({ do: 'drop', because: 'edited' });
    expect(step(after([remove]), gone)).toEqual({ do: 'done' });
  });
});

describe('the list', () => {
  const shown = (change: OtpChange | undefined, keys = 'p:0', records = [record()]) =>
    layOtpChanges(records, [change!], keys);

  it('shows changes at once, and that they are on their way', () => {
    expect(shown(after([paint]))).toMatchObject([{ id: 'a', color: 'teal', pending: 'sending' }]);
    expect(shown({ ...after([paint])!, failures: 1 })).toMatchObject([{ pending: 'waiting' }]);
    expect(shown({ ...after([paint])!, problem: 'No' })).toMatchObject([{ pending: 'attention' }]);
    expect(shown(after([remove]))).toEqual([]);
    expect(shown(after([create], null), 'p:0', [])).toMatchObject([{ id: 'a', position: 5, payload: payload('new') }]);
  });

  it('shows no payload that today’s keys cannot open', () => {
    expect(shown(after([edit('1')]), 'p:1')).toMatchObject([{ payload: payload('theirs') }]);
    expect(shown(after([create], null), 'p:1', [])).toEqual([]);
  });

  it('shows an edited credential that was deleted elsewhere, but not one that was only painted', () => {
    expect(shown(after([edit('1')]), 'p:0', [gone])).toMatchObject([{ payload: payload('1'), deletedAt: null }]);
    expect(shown(after([paint]), 'p:0', [gone]).filter(({ deletedAt }) => !deletedAt)).toEqual([]);
  });
});

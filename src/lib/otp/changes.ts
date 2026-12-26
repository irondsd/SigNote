import { v7 as uuidv7 } from 'uuid';

import type { OtpCachedRecord } from '@/lib/otpStore';
import type { PendingMark } from '@/lib/tiers';

/**
 * What the user did to the Authenticator's records and the server has not
 * confirmed. One entry per record, with the values it is to have. Pure functions;
 * `sync.ts` keeps and sends them.
 *
 * There is no operation id: whether a change has arrived already shows in the
 * record itself. Every encryption has an IV of its own, which tells whose a
 * payload is.
 */

export type OtpFields = Partial<
  Pick<OtpCachedRecord, 'payload' | 'payloadVersion' | 'position' | 'archived' | 'color' | 'pattern'>
>;

export type OtpChange = {
  userId: string;
  /** The record's. */
  id: string;
  kind: 'create' | 'update' | 'delete';
  fields: OtpFields;
  /** The record it was made to. Null for a new one. */
  base: OtpCachedRecord | null;
  /** The IVs of the payloads sent so far. The server may have any of them, or none. */
  sent: string[];
  /** Which keys the payload is encrypted with; see `keysId`. */
  keys: string;
  /** Another one after each change, so that an answer to an earlier state is not taken for one to this. */
  version: string;
  madeAt: string;
  failures: number;
  /** Why it will not go through without the user: `OUTDATED`, or what the server said. */
  problem?: string;
};

/** The payload is encrypted with keys that have been replaced. */
export const OUTDATED = 'OUTDATED';

/** An account's keys at one time. A reset gives it another profile, a key change another generation. */
export const keysId = ({ profileId, generation = 0 }: { profileId: string; generation?: number | null }) =>
  `${profileId}:${generation ?? 0}`;

/**
 * Whether `record`, under the keys `now`, is still the credential that `base` was
 * under earlier ones. The ciphertext cannot tell, as it is a new one. But a key
 * change raises every record's revision by one, just as any other change does: if
 * it has risen by more than there were key changes, somebody changed the record.
 */
export function isSameAfterKeyChange(
  { base, keys }: Pick<OtpChange, 'base' | 'keys'>,
  record: OtpCachedRecord | undefined,
  now: string,
): boolean {
  const [profile, generation] = splitKeys(keys);
  const [profileNow, generationNow] = splitKeys(now);
  const changes = generationNow - generation;
  return !!base && !!record && profile === profileNow && changes > 0 && record.revision === base.revision + changes;
}

const splitKeys = (keys: string): [profile: string, generation: number] => {
  const at = keys.lastIndexOf(':');
  return [keys.slice(0, at), Number(keys.slice(at + 1))];
};

export type OtpInput = { kind: 'create' | 'update'; fields: OtpFields } | { kind: 'delete' };

/** Adds a change to what is waiting for the record. Null if that leaves nothing to say. */
export function addOtpChange(
  waiting: OtpChange | undefined,
  input: OtpInput,
  about: Pick<OtpChange, 'userId' | 'id' | 'base' | 'keys'>,
): OtpChange | null {
  const now = new Date().toISOString();
  const next: OtpChange = {
    ...(waiting ?? { ...about, kind: input.kind, fields: {}, sent: [], madeAt: now }),
    // Without a payload of its own the change shows the server's, which may be a newer one by now.
    base: (!waiting?.fields.payload && about.base) || (waiting ?? about).base,
    version: uuidv7(),
    failures: 0,
    problem: undefined,
  };
  if (input.kind === 'delete') {
    // The server never hears of a record that came and went here.
    if (waiting?.kind === 'create' && waiting.sent.length === 0) return null;
    // What was on screen: the change's own payload, or, where today's keys do not open that, the record.
    const isOwnShown = !!waiting?.fields.payload && waiting.keys === about.keys;
    const seen = !isOwnShown && about.base ? { base: about.base, keys: about.keys } : {};
    return { ...next, ...seen, kind: 'delete', fields: {} };
  }
  if (waiting?.kind === 'delete') return waiting;
  const fields = { ...next.fields, ...input.fields };
  if (input.fields.payload) return { ...next, keys: about.keys, fields };
  return { ...next, fields, problem: waiting?.problem === OUTDATED ? OUTDATED : undefined };
}

/** What of the change the record does not have yet. */
export function missingIn(record: OtpCachedRecord, { fields }: OtpChange): OtpFields {
  const { payload, payloadVersion: _made, ...style } = fields;
  const missing = Object.entries(style).filter(([name, value]) => record[name as keyof OtpFields] !== value);
  return {
    ...Object.fromEntries(missing),
    ...(payload && payload.iv !== record.payload?.iv && { payload }),
  };
}

export type OtpStep =
  /** The server has it. */
  | { do: 'done' }
  | { do: 'create' }
  | { do: 'update'; revision: number; fields: OtpFields }
  | { do: 'delete'; revision: number }
  /** The credential was changed elsewhere, or is gone. This one becomes a record of its own, so that no seed is lost. */
  | { do: 'copy' }
  /** Overtaken by what another device did. */
  | { do: 'drop'; because: 'gone' | 'edited' };

/** What to do about a change, given the record as the server has it. */
export function nextStep(change: OtpChange, record: OtpCachedRecord | undefined): OtpStep {
  const { kind, fields, base, sent } = change;
  const live = record && !record.deletedAt && record.payload ? record : undefined;
  const isKnown = !!live && [base?.payload?.iv, fields.payload?.iv, ...sent].includes(live.payload!.iv);

  if (kind === 'delete') {
    if (!live) return { do: 'done' };
    return isKnown ? { do: 'delete', revision: live.revision } : { do: 'drop', because: 'edited' };
  }
  if (!live) {
    if (kind === 'create' && !record) return { do: 'create' };
    // It had arrived as it is, was seen elsewhere, and deleted there.
    const wasSeen = kind === 'create' && sent.join() === fields.payload?.iv;
    return fields.payload && !wasSeen ? { do: 'copy' } : { do: 'drop', because: 'gone' };
  }
  if (fields.payload && !isKnown) return { do: 'copy' };
  const missing = missingIn(live, change);
  return Object.keys(missing).length === 0
    ? { do: 'done' }
    : { do: 'update', revision: live.revision, fields: missing };
}

export type ShownRecord = OtpCachedRecord & { pending?: PendingMark };

/** The records with the unsent changes laid on top, as far as `keys` can read them. */
export function layOtpChanges(
  records: OtpCachedRecord[],
  changes: readonly OtpChange[],
  keys: string | null,
): ShownRecord[] {
  if (changes.length === 0) return records;
  const shown = new Map<string, ShownRecord>(records.map((record) => [record.id, record]));
  for (const change of changes) {
    const { id, kind, base, madeAt } = change;
    if (kind === 'delete') {
      shown.delete(id);
      continue;
    }
    const { payload, ...style } = change.fields;
    const readable = payload && change.keys === keys ? { payload } : {};
    const record = shown.get(id);
    const isThere = record && !record.deletedAt;
    if (!isThere && !readable.payload) continue;
    shown.set(id, {
      ...(isThere ? record : (base ?? blankRecord(change))),
      ...style,
      ...readable,
      updatedAt: madeAt,
      deletedAt: null,
      pending: change.problem ? 'attention' : change.failures > 0 ? 'waiting' : 'sending',
    });
  }
  return [...shown.values()];
}

const blankRecord = ({ userId, id, madeAt }: OtpChange): OtpCachedRecord => ({
  userId,
  id,
  payload: null,
  payloadVersion: 1,
  position: 0,
  revision: 0,
  archived: false,
  color: null,
  pattern: null,
  updatedAt: madeAt,
  deletedAt: null,
});

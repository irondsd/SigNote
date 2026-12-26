import { v7 as uuidv7 } from 'uuid';

import { classifyFailure } from '@/lib/sync/classifyFailure';
import type { OtpCachedRecord } from '@/lib/otpStore';
import type { EncryptedPayload } from '@/types/crypto';
import { isSameAfterKeyChange, nextStep, OUTDATED, type OtpChange, type OtpFields } from './changes';
import type { OtpOutbox } from './outbox';

/** Sending the Authenticator's unsent changes, whatever the network does in between. */

/** Which record it was about, as far as that can be told: its name is encrypted. */
export type OtpNotice = { kind: 'copied' | 'gone' | 'edited' | 'refused'; id: string };

export type OtpSendDeps = {
  userId: string;
  /** The keys of the account today; see `keysId`. */
  keys: string;
  /** The records as the server just had them. Kept up to date with its answers. */
  records: Map<string, OtpCachedRecord>;
  outbox: Pick<OtpOutbox, 'all' | 'update'>;
  api: {
    create: (id: string, fields: OtpFields) => Promise<OtpCachedRecord>;
    update: (id: string, revision: number, fields: OtpFields) => Promise<OtpCachedRecord>;
    remove: (id: string, revision: number) => Promise<OtpCachedRecord>;
    reorder: (items: { id: string; position: number }[]) => Promise<OtpCachedRecord[]>;
  };
  /** The record a compare-and-set failed against, null if there is none. Undefined for any other error. */
  conflictOf: (error: unknown) => OtpCachedRecord | null | undefined;
  /** Stores what the server answered, before the change is forgotten. */
  keep: (records: OtpCachedRecord[]) => Promise<void>;
  /** Encrypts a payload for another record. Null without the key. */
  reseal: (payload: EncryptedPayload, from: string, to: string) => Promise<EncryptedPayload | null>;
  tell?: (notice: OtpNotice) => void;
  isCurrent?: () => boolean;
};

/** One change needs two at most; each answer that something changed meanwhile allows for more. */
const MAX_STEPS = 8;

/** Rejects if the server cannot be asked now. What was not dealt with then stays where it is. */
export async function sendOtpChanges(deps: OtpSendDeps): Promise<void> {
  const { userId, outbox } = deps;
  await sendPositions(deps);
  const waiting = [...(await outbox.all(userId))].sort((a, b) => (a.madeAt < b.madeAt ? -1 : 1));
  for (const { id } of waiting) {
    try {
      await sendOne(deps, id);
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure !== 'refused') {
        await outbox.update(userId, id, (now) => now && { ...now, failures: now.failures + 1 });
        throw error;
      }
      const problem = (error as Error).message;
      let isNews = false;
      await outbox.update(userId, id, (now) => {
        isNews = !!now && now.problem !== problem;
        return now && { ...now, problem };
      });
      if (isNews) deps.tell?.({ kind: 'refused', id });
    }
  }
}

/** A list put into a new order is one request, not one for each record. */
async function sendPositions({ userId, outbox, records, api, keep }: OtpSendDeps): Promise<void> {
  const moved = (await outbox.all(userId)).flatMap((change) => {
    const step = nextStep(change, records.get(change.id));
    if (step.do !== 'update' || Object.keys(step.fields).join() !== 'position') return [];
    return [{ id: change.id, position: step.fields.position! }];
  });
  if (moved.length < 3) return;
  const answer = await api.reorder(moved);
  await keep(answer);
  for (const record of answer) records.set(record.id, record);
}

async function sendOne(deps: OtpSendDeps, id: string): Promise<void> {
  const { userId, keys, outbox, records, api, conflictOf, keep, reseal, tell, isCurrent = () => true } = deps;

  /** Alters the change unless the user did so in the meantime. */
  const alter = (change: OtpChange, to: (change: OtpChange) => OtpChange | null) =>
    outbox.update(userId, id, (now) => (now?.version === change.version ? to(now) : now));

  for (let step = 0; step < MAX_STEPS && isCurrent(); step++) {
    let change = (await outbox.all(userId)).find((other) => other.id === id);
    if (!change) return;
    if (change.keys !== keys) {
      if (change.fields.payload) {
        if (change.problem !== OUTDATED) await alter(change, (now) => ({ ...now, problem: OUTDATED }));
        return;
      }
      // The key change encrypted the server's record anew. For new looks that makes no difference, but a
      // deletion is only for the credential that was seen. With the old base it is not carried out.
      const record = records.get(id);
      const isAsSeen = change.kind !== 'delete' || isSameAfterKeyChange(change, record, keys);
      const base = (isAsSeen && record) || change.base;
      const adopted = await alter(change, (now) => ({ ...now, keys, base }));
      if (!adopted) return;
      change = adopted;
    }

    const next = nextStep(change, records.get(id));
    if (next.do === 'done') {
      await alter(change, () => null);
      continue;
    }
    if (next.do === 'drop') {
      const dropped = await alter(change, () => null);
      if (!dropped) tell?.({ kind: next.because, id });
      continue;
    }
    if (next.do === 'copy') {
      if (await copy(change)) continue;
      return;
    }

    const sending = next.do === 'create' ? change.fields : next.do === 'update' ? next.fields : {};
    if (sending.payload) {
      const { iv } = sending.payload;
      const marked = await alter(change, (now) => ({ ...now, sent: [...new Set([...now.sent, iv])] }));
      if (marked?.version !== change.version) continue;
    }
    try {
      const answer =
        next.do === 'create'
          ? await api.create(id, sending)
          : next.do === 'update'
            ? await api.update(id, next.revision, sending)
            : await api.remove(id, next.revision);
      await keep([answer]);
      records.set(id, answer);
    } catch (error) {
      const current = conflictOf(error);
      if (current === undefined) throw error;
      if (current) {
        await keep([current]);
        records.set(id, current);
      } else records.delete(id);
    }
  }

  /** Two devices changed the same credential, or one deleted it: this one's goes on as another record. */
  async function copy(change: OtpChange): Promise<boolean> {
    const { payload, ...style } = change.fields;
    const copyId = uuidv7();
    const resealed = await reseal(payload!, id, copyId);
    if (!resealed) return false;
    const {
      payloadVersion = 1,
      position = 0,
      archived = false,
      color = null,
      pattern = null,
    } = {
      ...(change.base ?? {}),
      ...style,
    };
    const fields = { payload: resealed, payloadVersion, position, archived, color, pattern };
    const about = { userId, id: copyId, base: null, sent: [], keys, madeAt: change.madeAt, failures: 0 };
    // First the copy: if this is where it ends, there are two instead of none.
    await outbox.update(userId, copyId, () => ({ ...about, kind: 'create', fields, version: uuidv7() }));
    const record = records.get(id);
    const isThere = !!record && !record.deletedAt;
    await alter(change, (now) => (isThere ? { ...now, kind: 'update', fields: style, base: record } : null));
    tell?.({ kind: 'copied', id });
    await sendOne(deps, copyId);
    return true;
  }
}

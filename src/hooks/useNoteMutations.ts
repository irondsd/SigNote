'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { toast } from 'sonner';
import { v7 as uuidv7 } from 'uuid';

import { POSITION_STEP } from '@/config/constants';
import posthog from '@/lib/analytics';
import { snapshotLists, topPosition } from '@/lib/queryCache';
import { applyOps } from '@/lib/sync/applyPending';
import { addChange, pendingQueues } from '@/lib/sync/client';
import { knownNote } from '@/lib/sync/queryLists';
import type { SealedSeal, SealedSecret } from '@/lib/sync/sealed';
import type { Change, NoteText, Row, TextSource } from '@/lib/sync/types';
import { TIER_ITEM, type Tier, type TierNotes } from '@/lib/tiers';

/**
 * Notes, Secrets and Seals are changed on this device first and sent from there;
 * see `lib/sync`. These mutations succeed as soon as the change is stored, with
 * or without a connection, and fail only if this device cannot keep it either.
 */

/** The body as the tier stores it. */
type Body = { notes: { content: string }; secrets: SealedSecret; seals: SealedSeal };

export type CreateInput<T extends Tier> = Body[T] & {
  /** A Seal is encrypted for an id, so that has to exist first. */
  id?: string;
  title: string;
  color?: string | null;
  pattern?: string | null;
  tags?: string[];
};

type NoteRef<T extends Tier> = {
  id: string;
  /** The note as it is shown, for the case that no list has it any more. */
  note: TierNotes[T];
};

/** The metadata a note update may carry, whatever its tier. */
export type MetaUpdate = {
  archived?: boolean;
  /** Sent with `archived`: a date snoozes the note, `null` ends its snooze. */
  snoozedUntil?: string | null;
  color?: string | null;
  pattern?: string | null;
  position?: number;
  pinned?: boolean;
  expiresAt?: string | null;
  burnAfterReading?: boolean;
  tags?: string[];
};

export type UpdateInput<T extends Tier> = NoteRef<T> &
  MetaUpdate & {
    title?: string;
    /** With a title or body: what they were based on, and a name for what comes out. */
    from?: TextSource;
    opId?: string;
  } & (Body[T] | { [K in keyof Body[T]]?: undefined });

/** Keeps track of which text an open editor builds on, so that the server can tell whether it changed elsewhere. */
export function useTextSource(tier: Tier, note: TierNotes[Tier]) {
  const queryClient = useQueryClient();
  const source = useRef<TextSource | 'latest'>({ contentRev: note.contentRev, textOp: note.textOp });
  return useMemo(() => {
    const current = (): TextSource =>
      source.current === 'latest' ? { contentRev: knownNote(queryClient, tier, note._id)?.contentRev } : source.current;
    return {
      current,
      /** The editor's text is being saved: `from` is what it replaces, `opId` what it will be known by. */
      replace(): { from: TextSource; opId: string } {
        const from = current();
        const opId = uuidv7();
        source.current = { ...from, textOp: opId };
        return { from, opId };
      },
      /** The server put another text there on request, and the lists have it. */
      restored() {
        source.current = 'latest';
      },
    };
  }, [note._id, queryClient, tier]);
}

/** Above everything known to be in the lists, sent or not. */
function useTopPosition(tier: Tier) {
  const queryClient = useQueryClient();
  return () => {
    const pending = pendingQueues().flatMap((queue) =>
      queue.tier === tier ? [applyOps(queue.confirmed, queue.ops, queue.noteId)?.position ?? 0] : [],
    );
    return Math.max(topPosition(snapshotLists<Row>(queryClient, tier)), ...pending.map((at) => at + POSITION_STEP));
  };
}

const TEXT_FIELDS = ['title', 'content', 'encryptedBody', 'wrappedNoteKey', 'fileIds'] as const;

function textIn(input: NoteText): NoteText | null {
  const given = TEXT_FIELDS.filter((field) => input[field] !== undefined);
  return given.length > 0 ? Object.fromEntries(given.map((field) => [field, input[field]])) : null;
}

/** The first field present wins, in this order; the UI only ever changes one thing at a time. */
function changeOf(input: MetaUpdate & NoteText, top: () => number): Change {
  if ('snoozedUntil' in input) {
    const until = input.snoozedUntil ?? null;
    return { kind: 'snooze', until, ...(until === null && { position: top() }) };
  }
  if (input.archived !== undefined) return { kind: 'archived', archived: input.archived };
  if (input.color !== undefined) return { kind: 'color', color: input.color };
  if (input.pattern !== undefined) return { kind: 'pattern', pattern: input.pattern };
  if (input.tags) return { kind: 'tags', tags: input.tags };
  if (input.position !== undefined) return { kind: 'position', position: input.position };
  const text = textIn(input);
  if (text) return { kind: 'content', text };
  const { pinned, expiresAt, burnAfterReading } = input;
  return {
    kind: 'meta',
    meta: {
      ...(pinned !== undefined && { pinned }),
      ...(expiresAt !== undefined && { expiresAt }),
      ...(burnAfterReading !== undefined && { burnAfterReading }),
    },
  };
}

const notStored = (tier: Tier, operation: string) => () => {
  const verb = operation === 'update' ? 'save' : operation;
  posthog.capture('mutation_failed', { tier: TIER_ITEM[tier], operation });
  toast.error(`Failed to ${verb} ${TIER_ITEM[tier]}`, {
    description: 'This device has no room for it, or does not allow storing anything.',
  });
};

const generationOf = (input: object) => (input as { generation?: number }).generation;

export function useCreateNote<T extends Tier>(tier: T) {
  const top = useTopPosition(tier);
  return useMutation({
    mutationFn: async (input: CreateInput<T>) => {
      const { id: noteId = uuidv7(), title, color = null, pattern = null, tags = [] } = input;
      const note = { ...textIn(input as NoteText), title, color, pattern, tags, position: top() };
      await addChange({ tier, noteId, change: { kind: 'create', note }, generation: generationOf(input) });
      return noteId;
    },
    onSuccess: () => posthog.capture(`${TIER_ITEM[tier]}_created`),
    onError: notStored(tier, 'create'),
  });
}

export function useUpdateNote<T extends Tier>(tier: T) {
  const top = useTopPosition(tier);
  return useMutation({
    mutationFn: ({ id, note, ...input }: UpdateInput<T>) =>
      addChange({
        tier,
        noteId: id,
        change: changeOf(input as MetaUpdate & NoteText, top),
        note: note as Row,
        from: input.from,
        id: input.opId,
        generation: generationOf(input),
      }),
    onSuccess: (_data, input) => {
      const item = TIER_ITEM[tier];
      if ('snoozedUntil' in input) posthog.capture(`${item}_snoozed`, { snoozed: input.snoozedUntil !== null });
      else if (input.archived !== undefined) posthog.capture(`${item}_archived`, { archived: input.archived });
      else if (textIn(input as NoteText)) posthog.capture(`${item}_updated`);
    },
    onError: notStored(tier, 'update'),
  });
}

export function useDeleteNote<T extends Tier>(tier: T) {
  return useMutation({
    mutationFn: ({ id, note, from }: NoteRef<T> & { from: TextSource }) =>
      addChange({ tier, noteId: id, change: { kind: 'delete' }, note: note as Row, from }),
    onSuccess: () => posthog.capture(`${TIER_ITEM[tier]}_deleted`),
    onError: notStored(tier, 'delete'),
  });
}

export function useUndeleteNote<T extends Tier>(tier: T) {
  return useMutation({
    mutationFn: ({ id, note }: NoteRef<T>) =>
      addChange({ tier, noteId: id, change: { kind: 'restore' }, note: note as Row }),
    onError: notStored(tier, 'restore'),
  });
}

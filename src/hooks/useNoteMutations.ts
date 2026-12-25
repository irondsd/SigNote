'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { toast } from 'sonner';
import { v7 as uuidv7 } from 'uuid';

import posthog from '@/lib/analytics';
import { snapshotLists, topPosition } from '@/lib/queryCache';
import { addChange, pendingQueues } from '@/lib/sync/client';
import { applyOps } from '@/lib/sync/applyPending';
import { knownNote } from '@/lib/sync/queryLists';
import type { Change, Row, TextSource } from '@/lib/sync/types';
import type { CachedNote } from '@/lib/tiers';
import { POSITION_STEP } from '@/config/constants';
import type { CommonUpdate } from './internal/tierClient';
import type { CreateInput } from './internal/useTierMutations';

/**
 * Notes are changed on this device first and sent from there; see `lib/sync`.
 * These mutations succeed as soon as the change is stored, with or without a
 * connection, and fail only if this device cannot keep it either.
 */

/** Keeps track of which text an open editor builds on, so that the server can tell whether it changed elsewhere. */
export function useTextSource(note: CachedNote) {
  const queryClient = useQueryClient();
  const source = useRef<TextSource | 'latest'>({ contentRev: note.contentRev, textOp: note.textOp });
  return useMemo(() => {
    const current = (): TextSource =>
      source.current === 'latest'
        ? { contentRev: knownNote(queryClient, 'notes', note._id)?.contentRev }
        : source.current;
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
  }, [note._id, queryClient]);
}

type NoteRef = {
  id: string;
  /** The note as it is shown, for the case that no list has it any more. */
  note: CachedNote;
};
export type UpdateNoteInput = NoteRef &
  CommonUpdate & {
    title?: string;
    content?: string;
    /** With a title or content: what they were based on, and a name for what comes out. */
    from?: TextSource;
    opId?: string;
  };

/** Above everything known to be in the lists, sent or not. */
function useTopPosition() {
  const queryClient = useQueryClient();
  return () => {
    const pending = pendingQueues().flatMap(({ tier, confirmed, ops, noteId }) =>
      tier === 'notes' ? [applyOps(confirmed, ops, noteId)?.position ?? 0] : [],
    );
    return Math.max(topPosition(snapshotLists<Row>(queryClient, 'notes')), ...pending.map((at) => at + POSITION_STEP));
  };
}

/** The first field present wins, in this order; the UI only ever changes one thing at a time. */
function changeOf(input: Omit<UpdateNoteInput, 'id' | 'note'>, top: () => number): Change {
  if ('snoozedUntil' in input) {
    const until = input.snoozedUntil ?? null;
    return { kind: 'snooze', until, ...(until === null && { position: top() }) };
  }
  if (input.archived !== undefined) return { kind: 'archived', archived: input.archived };
  if (input.color !== undefined) return { kind: 'color', color: input.color };
  if (input.pattern !== undefined) return { kind: 'pattern', pattern: input.pattern };
  if (input.tags) return { kind: 'tags', tags: input.tags };
  if (input.position !== undefined) return { kind: 'position', position: input.position };
  const { title, content, pinned, expiresAt, burnAfterReading } = input;
  if (title !== undefined || content !== undefined) {
    return {
      kind: 'content',
      text: { ...(title !== undefined && { title }), ...(content !== undefined && { content }) },
    };
  }
  return {
    kind: 'meta',
    meta: {
      ...(pinned !== undefined && { pinned }),
      ...(expiresAt !== undefined && { expiresAt }),
      ...(burnAfterReading !== undefined && { burnAfterReading }),
    },
  };
}

const notStored = (operation: string, message: string) => () => {
  posthog.capture('mutation_failed', { tier: 'note', operation });
  toast.error(message, { description: 'This device has no room for it, or does not allow storing anything.' });
};

export const useCreateNote = () => {
  const top = useTopPosition();
  return useMutation({
    mutationFn: async ({ color = null, pattern = null, tags = [], ...text }: CreateInput & { content: string }) => {
      const noteId = uuidv7();
      const note = { ...text, color, pattern, tags, position: top() };
      await addChange({ tier: 'notes', noteId, change: { kind: 'create', note } });
      return noteId;
    },
    onSuccess: () => posthog.capture('note_created'),
    onError: notStored('create', 'Failed to create note'),
  });
};

export const useUpdateNote = () => {
  const top = useTopPosition();
  return useMutation({
    mutationFn: ({ id, note, ...input }: UpdateNoteInput) =>
      addChange({
        tier: 'notes',
        noteId: id,
        change: changeOf(input, top),
        note: note as Row,
        from: input.from,
        id: input.opId,
      }),
    onSuccess: (_data, input) => {
      if ('snoozedUntil' in input) posthog.capture('note_snoozed', { snoozed: input.snoozedUntil !== null });
      else if (input.archived !== undefined) posthog.capture('note_archived', { archived: input.archived });
      else if (input.title !== undefined || input.content !== undefined) posthog.capture('note_updated');
    },
    onError: notStored('update', 'Failed to save note'),
  });
};

export const useDeleteNote = () =>
  useMutation({
    mutationFn: ({ id, note, from }: NoteRef & { from: TextSource }) =>
      addChange({ tier: 'notes', noteId: id, change: { kind: 'delete' }, note: note as Row, from }),
    onSuccess: () => posthog.capture('note_deleted'),
    onError: notStored('delete', 'Failed to delete note'),
  });

export const useUndeleteNote = () =>
  useMutation({
    mutationFn: ({ id, note }: NoteRef) =>
      addChange({ tier: 'notes', noteId: id, change: { kind: 'restore' }, note: note as Row }),
    onError: notStored('restore', 'Failed to restore note'),
  });

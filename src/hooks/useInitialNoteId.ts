'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { openNoteRequest, requestOpenNote, subscribeOpenNote } from '@/lib/openNote';
import type { Tier } from '@/lib/tiers';

type Options = { history?: boolean };

/**
 * Opens the note named by `?id=` once the list that holds it has loaded, and
 * later any note of the tier that another part of the app asks for.
 */
export function useInitialNoteId<T extends { _id: string }>(
  notes: T[],
  onOpen: (note: T, options?: Options) => void,
  { ready = true, tier }: { ready?: boolean; tier?: Tier } = {},
) {
  const [initialNoteId, setInitialNoteId] = useState<string | null>(null);
  const openedInitialRef = useRef(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInitialNoteId(new URLSearchParams(window.location.search).get('id'));
  }, []);

  useEffect(() => {
    if (!ready || !initialNoteId || openedInitialRef.current) return;
    const note = notes.find((n) => n._id === initialNoteId);
    if (!note) return;
    openedInitialRef.current = true;
    onOpen(note);
  }, [notes, initialNoteId, onOpen, ready]);

  const request = useSyncExternalStore(subscribeOpenNote, openNoteRequest, () => null);
  useEffect(() => {
    if (!ready || !request || request.tier !== tier) return;
    const note = notes.find((n) => n._id === request.id);
    if (!note) return;
    requestOpenNote(null);
    onOpen(note, { history: request.history });
  }, [notes, onOpen, ready, request, tier]);
}

'use client';

import { useEffect, useRef, useState } from 'react';

/** Opens the note named by `?id=` once the list that holds it has loaded. */
export function useInitialNoteId<T extends { _id: string }>(notes: T[], onOpen: (note: T) => void, ready = true) {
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
}

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/core';
import { useTagCountBump } from '@/hooks/useTagMutations';
import { useBurnArming } from '@/hooks/useBurnArming';
import { isOnline } from '@/lib/connectivity';
import { isInArchive, isSnoozeDue } from '@/lib/snooze';
import type { CachedNote } from '@/lib/tiers';

/** The metadata-only patches this hook emits; a subset of every tier's update input. */
type MetaPatch = { id: string } & Partial<{
  archived: boolean;
  snoozedUntil: string | null;
  color: string | null;
  pattern: string | null;
  tags: string[];
  pinned: boolean;
  expiresAt: string | null;
  burnAfterReading: boolean;
}>;

type NoteMeta = Pick<
  CachedNote,
  | '_id'
  | 'title'
  | 'archived'
  | 'color'
  | 'pattern'
  | 'updatedAt'
  | 'pinned'
  | 'expiresAt'
  | 'burnAfterReading'
  | 'snoozedUntil'
  | 'tags'
>;

/**
 * The view/edit state and metadata handlers shared by NoteModal,
 * SecretNoteModal and SealNoteModal — title, style, pin, expiry, tags, archive,
 * formatting-bar and version-history toggles. Each tier still owns its own
 * content/encryption, save and delete logic.
 *
 * `save` is the tier's `updateX.mutateAsync`; `burnReady` gates burn-arming until
 * the body is readable (seals arm only after decrypt).
 */
export function useNoteModalMeta(
  note: NoteMeta,
  save: (patch: MetaPatch) => Promise<unknown>,
  options?: {
    burnReady?: boolean;
    /** Changes are kept while there is no connection, instead of failing. */
    worksOffline?: boolean;
    startInHistory?: boolean;
  },
) {
  const noteId = note._id;
  // The mutation reports its own failure; here it only has to be undone.
  const update = (patch: MetaPatch, revert?: () => void) => {
    save(patch).catch(() => revert?.());
  };

  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(note.title);
  const [savedTitle, setSavedTitle] = useState(note.title);
  // A note back from a snooze is still `archived` in storage but lists as
  // active, so it must read as active here too (see `lib/snooze.ts`).
  const [isArchived, setIsArchived] = useState(() => isInArchive(note));
  const [snoozedUntil, setSnoozedUntil] = useState<Date | string | null>(() =>
    isSnoozeDue(note) ? null : (note.snoozedUntil ?? null),
  );
  // The date this note came back on, frozen for the modal's lifetime: opening
  // the note ends the snooze, and the banner saying so should outlive that.
  const [returnedFromSnooze] = useState<Date | string | null>(() =>
    isSnoozeDue(note) ? (note.snoozedUntil ?? null) : null,
  );
  const [color, setColor] = useState(note.color);
  const [pattern, setPattern] = useState(note.pattern);
  const [stylePickerOpen, setStylePickerOpen] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(note.updatedAt);
  const [showFormatBar, setShowFormatBar] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [pinned, setPinned] = useState(note.pinned);
  const [expiresAt, setExpiresAt] = useState<Date | string | null>(note.expiresAt);
  const [burnAfterReading, setBurnAfterReading] = useState(note.burnAfterReading);
  const [tags, setTags] = useState(note.tags);
  const [historyOpen, setHistoryOpen] = useState(options?.startInHistory ?? false);
  // Once history has been opened, returning to the note modal must not replay
  // the entrance animation — it's the same surface switching modes.
  const [historyWasOpen, setHistoryWasOpen] = useState(options?.startInHistory ?? false);
  const [menuOpened, setMenuOpened] = useState(false);
  const bumpTagCounts = useTagCountBump();

  const handleArchiveToggle = () => {
    const next = !isArchived;
    setIsArchived(next);
    setSnoozedUntil(null);
    update({ id: noteId, archived: next }, () => {
      setIsArchived((value) => (value === next ? isArchived : value));
      setSnoozedUntil(snoozedUntil);
    });
  };

  /** A date snoozes the note into the archive; `null` wakes it early. */
  const handleSnooze = (until: Date | null) => {
    const nextArchived = until !== null;
    setIsArchived(nextArchived);
    setSnoozedUntil(until);
    update({ id: noteId, archived: nextArchived, snoozedUntil: until ? until.toISOString() : null }, () => {
      setIsArchived((value) => (value === nextArchived ? isArchived : value));
      setSnoozedUntil((value) => (value === until ? snoozedUntil : value));
    });
  };

  // First open of a note that came back from a snooze: make it an ordinary
  // active note again. Skipped where that could only fail: the note then keeps
  // its marker until it is next opened with a connection.
  const wokeRef = useRef(false);
  const saveRef = useRef(save);
  const worksOffline = options?.worksOffline ?? false;
  useEffect(() => {
    saveRef.current = save;
  }, [save]);
  useEffect(() => {
    if (wokeRef.current || !returnedFromSnooze) return;
    if (!worksOffline && !isOnline()) return;
    wokeRef.current = true;
    saveRef.current({ id: noteId, archived: false, snoozedUntil: null }).catch(() => {});
  }, [noteId, returnedFromSnooze, worksOffline]);

  const handleColorChange = (newColor: string | null) => {
    setColor(newColor);
    update({ id: noteId, color: newColor }, () => setColor((value) => (value === newColor ? color : value)));
  };

  const handlePatternChange = (newPattern: string | null) => {
    setPattern(newPattern);
    update({ id: noteId, pattern: newPattern }, () => setPattern((value) => (value === newPattern ? pattern : value)));
  };

  const handleTagsChange = (ids: string[]) => {
    bumpTagCounts(
      ids.filter((id) => !tags.includes(id)),
      tags.filter((id) => !ids.includes(id)),
    );
    setTags(ids);
    update({ id: noteId, tags: ids }, () => {
      setTags((value) => (value === ids ? tags : value));
      bumpTagCounts(
        tags.filter((id) => !ids.includes(id)),
        ids.filter((id) => !tags.includes(id)),
      );
    });
  };

  const handleTogglePinned = (next: boolean) => {
    setPinned(next);
    update({ id: noteId, pinned: next }, () => setPinned((value) => (value === next ? pinned : value)));
  };

  const handleSetExpiry = (next: { expiresAt: Date | null; burnAfterReading: boolean }) => {
    setExpiresAt(next.expiresAt);
    setBurnAfterReading(next.burnAfterReading);
    update(
      {
        id: noteId,
        expiresAt: next.expiresAt ? next.expiresAt.toISOString() : null,
        burnAfterReading: next.burnAfterReading,
      },
      () => {
        setExpiresAt((value) => (value === next.expiresAt ? expiresAt : value));
        setBurnAfterReading((value) => (value === next.burnAfterReading ? burnAfterReading : value));
      },
    );
  };

  const { wasInitiallyBurning } = useBurnArming({
    initialBurn: note.burnAfterReading,
    expiresAt,
    isReady: options?.burnReady ?? true,
    onArm: () => update({ id: noteId, expiresAt: new Date().toISOString(), burnAfterReading: true }),
  });

  const openHistory = () => {
    setHistoryOpen(true);
    setHistoryWasOpen(true);
  };
  const closeHistory = useCallback(() => setHistoryOpen(false), []);

  /** Back to reading after a save. The request may still be on its way. */
  const finishEditing = () => {
    setUpdatedAt(new Date().toISOString());
    setEditing(false);
    setShowFormatBar(false);
  };

  /** The title half of restoring a version; the tier restores its own body. */
  const applyRestoredTitle = (restored: string) => {
    setTitle(restored);
    setSavedTitle(restored);
    setUpdatedAt(new Date().toISOString());
  };

  const isoDate = (date: Date | string | null) => (date instanceof Date ? date.toISOString() : date);

  return {
    noteId,
    /** The note's metadata as it is now, in the form the lists hold it. */
    saved: {
      archived: isArchived,
      snoozedUntil: isoDate(snoozedUntil),
      color,
      pattern,
      pinned,
      expiresAt: isoDate(expiresAt),
      burnAfterReading,
      tags,
    },
    editing,
    setEditing,
    title,
    setTitle,
    savedTitle,
    setSavedTitle,
    isArchived,
    snoozedUntil,
    returnedFromSnooze,
    handleSnooze,
    color,
    pattern,
    stylePickerOpen,
    setStylePickerOpen,
    updatedAt,
    showFormatBar,
    setShowFormatBar,
    editor,
    setEditor,
    isUploading,
    setIsUploading,
    pinned,
    expiresAt,
    burnAfterReading,
    tags,
    historyOpen,
    openHistory,
    closeHistory,
    historyWasOpen,
    finishEditing,
    applyRestoredTitle,
    menuOpened,
    setMenuOpened,
    handleArchiveToggle,
    handleColorChange,
    handlePatternChange,
    handleTagsChange,
    handleTogglePinned,
    handleSetExpiry,
    wasInitiallyBurning,
  };
}

export type NoteModalMeta = ReturnType<typeof useNoteModalMeta>;

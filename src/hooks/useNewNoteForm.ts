'use client';

import { useState } from 'react';
import type { Editor } from '@tiptap/core';
import { toast } from 'sonner';
import { useDraftRecovery } from '@/hooks/useDraftRecovery';
import { useTagCountBump } from '@/hooks/useTagMutations';
import { useUnsavedChanges } from '@/hooks/useUnsavedChanges';
import type { DraftContent, DraftData } from '@/lib/draft';
import { getNoteSaveError } from '@/lib/noteSaveValidation';

export type PreparedNote = { title: string; content: string };

type Options = {
  type: DraftData['type'];
  onClose: () => void;
  initialContent?: DraftContent;
  /** Encrypts the draft of a Secret or Seal. */
  mek?: CryptoKey | null;
  /** A new Seal's minted id and wrapped key, kept with the draft. */
  sealKey?: DraftContent['sealKey'];
};

const hasAttachment = (html: string) => /data-type="(file|image)-attachment"/.test(html);
const hasText = (html: string) => html.replace(/<[^>]*>/g, '').trim() !== '';

/** State of the "New note / secret / seal" editor. Encrypting is the tier's own business. */
export function useNewNoteForm({ type, onClose, initialContent, mek, sealKey }: Options) {
  const [title, setTitle] = useState(initialContent?.title ?? '');
  const [content, setContent] = useState(initialContent?.content ?? '');
  const [color, setColor] = useState<string | null>(initialContent?.color ?? null);
  const [pattern, setPattern] = useState<string | null>(initialContent?.pattern ?? null);
  const [tags, setTags] = useState<string[]>(initialContent?.tags ?? []);
  const [showFormatBar, setShowFormatBar] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const bumpTagCounts = useTagCountBump();

  const isEmpty = !title.trim() && !hasAttachment(content) && !hasText(content);
  const isDirty = !isEmpty;

  const recovery = useDraftRecovery(
    type,
    {
      title,
      content,
      color,
      pattern,
      tags,
      draftId: initialContent?.draftId,
      sourceId: initialContent?.sourceId,
      sealKey,
    },
    isDirty,
    mek,
  );
  const { confirmClose, discardDialog } = useUnsavedChanges({ isDirty, onDiscard: recovery.discard, onClose });

  /** What to save, or null when there is nothing to — or a reason not to, which it reports. */
  const prepare = (): PreparedNote | null => {
    const error = getNoteSaveError(title, content);
    if (error) {
      toast.error(error);
      return null;
    }
    if (isEmpty) return null;
    return { title: title.trim(), content: content.trim() };
  };

  /**
   * `showProgress` raises a loading toast for the whole request. The modal has
   * already closed and the optimistic card can't be opened yet, so for a save
   * that can take a while (a seal's two round trips, an attachment) this is the
   * only sign that it is still going.
   */
  const save = (request: () => Promise<unknown>, { showProgress = false }: { showProgress?: boolean } = {}) => {
    bumpTagCounts(tags, []);
    const name = type[0].toUpperCase() + type.slice(1);
    const toastId = showProgress ? toast.loading(`Saving ${type}…`) : undefined;
    recovery.save(async () => {
      try {
        const result = await request();
        if (toastId !== undefined) toast.success(`${name} saved`, { id: toastId, duration: 2000 });
        return result;
      } catch (error) {
        // The mutation raises its own error toast; this one just has to go.
        if (toastId !== undefined) toast.dismiss(toastId);
        bumpTagCounts([], tags);
        throw error;
      }
    });
  };

  return {
    type,
    title,
    setTitle,
    content,
    setContent,
    color,
    setColor,
    pattern,
    setPattern,
    tags,
    setTags,
    showFormatBar,
    setShowFormatBar,
    editor,
    setEditor,
    isUploading,
    setIsUploading,
    isEmpty,
    isDirty,
    prepare,
    save,
    recovery,
    confirmClose,
    discardDialog,
  };
}

export type NewNoteForm = ReturnType<typeof useNewNoteForm>;

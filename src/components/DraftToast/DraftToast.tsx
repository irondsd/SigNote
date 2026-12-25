'use client';

import { useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { toast } from 'sonner';
import {
  recoverableDrafts,
  loadDrafts,
  saveDraft,
  clearDraft,
  DRAFT_RECOVERY_EVENT,
  type StoredDraft,
} from '@/lib/draft';
import { extractFileIds } from '@/lib/fileIds';
import { releaseUploads } from '@/lib/releaseUploads';
import { useDraftRestore } from '@/contexts/DraftRestoreContext';

/** What an encrypted draft had uploaded can't be read here; the server drops it by itself in time. */
function dismiss(draft: StoredDraft) {
  clearDraft(draft);
  if (draft.content) void releaseUploads(extractFileIds(draft.content));
}

export function DraftToast() {
  const router = useRouter();
  const pathname = usePathname();
  const { setDraftRestore } = useDraftRestore();
  const { data: session, status } = useSession();

  useEffect(() => {
    const shown = new Set<string>();
    const userId = session?.user.id;
    if (status !== 'authenticated' || !userId) return;
    const show = (draft: StoredDraft) => {
      const id = `draft-${draft.draftId ?? 'legacy'}`;
      shown.add(id);
      const label = draft.sourceId ? `unsaved changes to a ${draft.type}` : `an unsaved ${draft.type} draft`;
      toast(`You have ${label}`, {
        id,
        description: `"${draft.title.trim() || 'Untitled'}"${draft.sourceId ? ' — recover as a new copy.' : ''}`,
        duration: Infinity,
        action: {
          label: 'Continue',
          onClick: () => {
            toast.dismiss(id);
            // The recovery copy stays durable until the recovered form saves.
            const latest = loadDrafts(userId).find((entry) => entry.draftId === draft.draftId) ?? draft;
            const restored = { ...latest, draftId: draft.draftId ?? crypto.randomUUID() };
            saveDraft(restored);
            if (!draft.draftId) clearDraft(draft);
            setDraftRestore(restored);
            const targetPath = draft.type === 'note' ? '/' : `/${draft.type}s`;
            if (pathname !== targetPath) router.push(targetPath);
          },
        },
        cancel: { label: 'Dismiss', onClick: () => dismiss(draft) },
      });
    };
    const recover = () => {
      const existing = new Set(loadDrafts(userId).map((draft) => `draft-${draft.draftId ?? 'legacy'}`));
      shown.forEach((id) => {
        if (!existing.has(id)) {
          toast.dismiss(id);
          shown.delete(id);
        }
      });
      recoverableDrafts(userId).forEach(show);
    };
    const onFailure = (event: Event) => {
      const draft = (event as CustomEvent<StoredDraft | undefined>).detail;
      if (draft?.ownerUserId === userId) show(draft);
      else recover();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') recover();
    };
    const timer = setTimeout(recover, 0);
    window.addEventListener(DRAFT_RECOVERY_EVENT, onFailure);
    window.addEventListener('pageshow', recover);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(DRAFT_RECOVERY_EVENT, onFailure);
      window.removeEventListener('pageshow', recover);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pathname, router, session?.user.id, setDraftRestore, status]);

  return null;
}

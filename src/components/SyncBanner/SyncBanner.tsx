'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { CloudOff, Info, TriangleAlert } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { ChangesDialog } from '@/components/ChangesDialog/ChangesDialog';
import { TooltipOrPopover } from '@/components/TooltipOrPopover/TooltipOrPopover';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { usePendingSummary } from '@/hooks/usePendingChanges';
import { openNoteRequest, subscribeOpenNote } from '@/lib/openNote';
import { isInArchive } from '@/lib/snooze';
import { pushChanges } from '@/lib/sync/client';
import { REVIEW_CHANGES_EVENT } from '@/lib/sync/notices';
import { knownNote } from '@/lib/sync/queryLists';
import { recentDays } from '@/lib/sync/recentDays';

const changes = (count: number) => (count === 1 ? '1 change' : `${count} changes`);

/** Goes to the page of a note that something asked to have opened. */
function useOpenNoteNavigation() {
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const request = useSyncExternalStore(subscribeOpenNote, openNoteRequest, () => null);
  useEffect(() => {
    if (!request) return;
    const note = knownNote(queryClient, request.tier, request.id);
    const root = request.tier === 'notes' ? '' : `/${request.tier}`;
    const target = note && isInArchive(note) ? `${root}/archive` : root || '/';
    if (pathname !== target) router.push(target);
  }, [pathname, queryClient, request, router]);
}

/** Says that there is no connection, and what has not reached the server for whatever reason. */
export function SyncBanner() {
  const isOnline = useOnlineStatus();
  const { waiting, blocked, failing } = usePendingSummary();
  const [reviewing, setReviewing] = useState(false);
  useOpenNoteNavigation();

  useEffect(() => {
    const review = () => setReviewing(true);
    window.addEventListener(REVIEW_CHANGES_EVENT, review);
    return () => window.removeEventListener(REVIEW_CHANGES_EVENT, review);
  }, []);

  const dialog = reviewing && <ChangesDialog onClose={() => setReviewing(false)} />;
  const unsent = waiting > 0 && (!isOnline || failing);
  if (isOnline && !unsent && blocked === 0) return dialog || null;

  return (
    <>
      <div
        data-testid="sync-banner"
        role="status"
        className="w-full bg-muted/30 text-muted-foreground text-sm flex flex-wrap items-center justify-center gap-2 px-4 py-2"
      >
        {!isOnline ? (
          <>
            <CloudOff className="h-3.5 w-3.5 shrink-0" />
            <span>You&apos;re offline{unsent && ` – ${changes(waiting)} waiting`}</span>
            <TooltipOrPopover trigger={<Info className="h-3.5 w-3.5 shrink-0 cursor-help" />}>
              <p className="max-w-xs">
                You can keep writing and changing your notes and Authenticator codes. Changes are kept on this device
                and sent when you&apos;re back online.
                {recentDays() !== undefined && ` Only notes from the last ${recentDays()} days are here.`}
              </p>
            </TooltipOrPopover>
          </>
        ) : (
          unsent && (
            <>
              <CloudOff className="h-3.5 w-3.5 shrink-0" />
              <span>{changes(waiting)} not sent yet</span>
              <Button variant="link" size="xs" onClick={() => void pushChanges().catch(() => undefined)}>
                Try now
              </Button>
            </>
          )
        )}
        {blocked > 0 && (
          <>
            <TriangleAlert className="h-3.5 w-3.5 shrink-0 text-destructive" />
            <span>
              {changes(blocked)} {blocked === 1 ? 'needs' : 'need'} your attention
            </span>
            <Button variant="link" size="xs" onClick={() => setReviewing(true)}>
              Review
            </Button>
          </>
        )}
      </div>
      {dialog}
    </>
  );
}

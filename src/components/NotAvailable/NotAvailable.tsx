'use client';

import { CloudOff, RotateCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';

import { EmptyStateLayout } from '@/components/EmptyState/EmptyStateLayout';
import { Button } from '@/components/ui/button';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';

type NotAvailableProps = {
  /** What to say offline; the default fits any list. */
  offlineHeading?: string;
  offlineSub?: string;
  /** One line, for a card among others. */
  compact?: boolean;
};

/** Shown in place of data that is not on this device, where "you have none" would be untrue. */
export function NotAvailable({
  offlineHeading = 'Not downloaded yet',
  offlineSub = "You're offline, and this hasn't been saved on this device. It will load when you're back online.",
  compact = false,
}: NotAvailableProps) {
  const isOnline = useOnlineStatus();
  const queryClient = useQueryClient();

  // Everything on the page that is still missing, not only what the caller shows.
  const retry = () =>
    void queryClient.refetchQueries({ type: 'active', predicate: (query) => query.state.data === undefined });

  if (compact) {
    return (
      <p data-testid="not-available" className="text-sm text-muted-foreground">
        {isOnline ? "Couldn't load this. Reload the page to try again." : "Not available while you're offline."}
      </p>
    );
  }

  return (
    <div data-testid="not-available">
      {isOnline ? (
        <EmptyStateLayout
          icon={<CloudOff size={48} strokeWidth={1.2} />}
          heading="Couldn't load this"
          sub="Something went wrong on the way. Your data is safe."
          action={
            <Button className="mt-2" variant="outline" onClick={retry}>
              <RotateCw size={14} />
              Try again
            </Button>
          }
        />
      ) : (
        <EmptyStateLayout icon={<CloudOff size={48} strokeWidth={1.2} />} heading={offlineHeading} sub={offlineSub} />
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';

import { keepRecentOnly } from '@/lib/sync/client';
import { RECENT_DAYS, recentDays } from '@/lib/sync/recentDays';
import { PreferenceRow } from './PreferenceRow';

const inMegabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1_000_000)).toLocaleString()} MB`;

async function spaceUsed(): Promise<number | undefined> {
  try {
    return (await navigator.storage.estimate()).usage;
  } catch {
    // Not every browser says.
    return undefined;
  }
}

/** How much this device keeps for offline use. Unlike the rows above it, this is not a setting of the account. */
export function OfflineCopyRow() {
  const [recentOnly, setRecentOnly] = useState(() => recentDays() !== undefined);
  const [used, setUsed] = useState<number>();

  useEffect(() => {
    void spaceUsed().then(setUsed);
  }, []);

  const change = async (only: boolean) => {
    setRecentOnly(only);
    await keepRecentOnly(only);
    setUsed(await spaceUsed());
  };

  return (
    <PreferenceRow
      testId="pref-recent-only"
      label="Keep only recent notes on this device"
      description={
        `Notes changed in the last ${RECENT_DAYS} days, and pinned ones, open offline.` +
        (used ? ` SigNote uses ${inMegabytes(used)} on this device.` : '')
      }
      moreInfo={
        'Normally this device keeps a copy of all your notes, so that everything opens and can be searched ' +
        'without a connection. Secrets and Seals are kept encrypted. Turn this on where space is short or the ' +
        'device is not yours alone. It applies to this device only, and nothing is deleted from your account.'
      }
      checked={recentOnly}
      onChange={(only) => void change(only)}
    />
  );
}

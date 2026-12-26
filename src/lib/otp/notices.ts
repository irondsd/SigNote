import { toast } from 'sonner';

import posthog from '@/lib/analytics';
import { REVIEW_CHANGES_EVENT } from '@/lib/sync/notices';
import type { OtpNotice } from './send';

/** Says what the user could not have expected. `name` is only known where the credential can be read. */
export function tellAboutOtp({ kind, id }: OtpNotice, name?: string): void {
  const it = name ? `“${name}”` : 'An Authenticator credential';
  const options = { id: `otp-${id}`, duration: 20_000 };
  if (kind === 'refused') posthog.capture('sync_blocked', { tier: 'auth', reason: kind });
  else posthog.capture('sync_conflict', { tier: 'auth', outcome: kind });
  switch (kind) {
    case 'copied':
      toast.info(`${it} was also changed or deleted on another device`, {
        ...options,
        description: 'Nothing is lost: what you changed here is now a credential of its own.',
      });
      break;
    case 'gone':
      toast.info(`${it} was deleted on another device`, {
        ...options,
        description: 'Your changes to it went with it.',
      });
      break;
    case 'edited':
      toast.info(`${it} was not deleted`, {
        ...options,
        description: 'It was changed on another device in the meantime.',
      });
      break;
    case 'refused':
      toast.warning(`${it} could not be saved to your account`, {
        ...options,
        duration: Infinity,
        description: 'It is still on this device.',
        action: { label: 'Review', onClick: () => window.dispatchEvent(new Event(REVIEW_CHANGES_EVENT)) },
      });
  }
}

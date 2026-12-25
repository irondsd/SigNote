import { useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';

const LINKED: Record<string, string> = {
  google: 'Google account linked successfully.',
  siwe: 'Ethereum wallet linked successfully.',
};

const LINK_ERRORS: Record<string, { message: string; duration?: number }> = {
  encrypted_data: {
    message:
      'This account has encrypted data (secrets or seals). Sign in to that account, erase its encryption profile under Danger Zone, then try again.',
    duration: 8000,
  },
  merge_collision: {
    message:
      'These accounts contain restored items with matching internal IDs, so they cannot be combined safely. Keep them separate or remove the duplicate data from one account first.',
    duration: 8000,
  },
  already_linked: { message: 'This sign-in method is already connected to a different account.' },
};
const UNKNOWN_ERROR = { message: 'Something went wrong while linking. Please try again.' };

/** Linking a sign-in method ends in a redirect here, with the outcome in the URL: report it once, then drop it. */
export function useLinkOutcome() {
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    const linked = searchParams.get('linked');
    const linkError = searchParams.get('link_error');
    if (!linked && !linkError) return;

    if (linked && LINKED[linked]) {
      toast.success(LINKED[linked]);
    } else if (linkError && linkError !== 'cancelled') {
      const { message, duration } = LINK_ERRORS[linkError] ?? UNKNOWN_ERROR;
      toast.error(message, { duration });
    }

    const url = new URL(window.location.href);
    url.searchParams.delete('linked');
    url.searchParams.delete('link_error');
    router.replace(url.pathname + (url.search || ''), { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

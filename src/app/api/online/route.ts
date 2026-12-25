import { ONLINE_HEADER, ONLINE_VALUE } from '@/config/constants';

export const dynamic = 'force-static';

/** Asked by `lib/connectivity.ts` to find out whether the app can reach us at all. */
export function GET() {
  return new Response('ok', { headers: { [ONLINE_HEADER]: ONLINE_VALUE } });
}

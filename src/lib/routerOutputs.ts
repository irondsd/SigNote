import type { inferRouterOutputs } from '@trpc/server';

import type { AppRouter } from '@/server/routers/_app';

/** What each procedure returns, as the client receives it: JSON, so dates are ISO strings. */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

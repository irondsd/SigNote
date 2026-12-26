import type { CopyState } from './database';
import type { FeedPage, Replica } from './replica';

/** Keeps this device's copy up to date with the server's change feed. */

/** How often in a row a page may turn out to be overtaken before the next occasion is awaited. */
const MAX_OVERTAKEN = 5;

export type PullDeps = {
  userId: string;
  replica: Replica;
  /** Must be refused if another account is signed in by now: the page is stored as this one's. */
  fetchPage: (request: { cursor: string | null; account: string }) => Promise<FeedPage>;
  isOnline?: () => boolean;
  /** Whether this is still the signed-in account. */
  isActive?: () => boolean;
  recentDays?: () => number | undefined;
  /** Runs `work` unless another tab is at it. */
  unlessBusy?: (work: () => Promise<void>) => Promise<void>;
};

export type Puller = ReturnType<typeof createPuller>;

export function createPuller({
  userId,
  replica,
  fetchPage,
  isOnline = () => true,
  isActive = () => true,
  recentDays = () => undefined,
  unlessBusy = (work) => work(),
}: PullDeps) {
  const catchUp = async () => {
    let state: CopyState | null = await replica.begin(userId, { recentDays: recentDays(), isAllowed: isActive });
    await replica.sweep(userId);
    state &&= (await replica.state(userId)) ?? null;
    let overtaken = 0;
    while (state && isActive() && isOnline() && overtaken < MAX_OVERTAKEN) {
      const page = await fetchPage({ cursor: state.cursor, account: userId });
      if (!isActive()) return;
      const applied = await replica.apply(state, page);
      if (applied.taken && !page.more) return;
      overtaken = applied.taken ? 0 : overtaken + 1;
      state = applied.state;
    }
  };

  let running: Promise<void> | null = null;
  let again = false;

  /** Gets everything that is new when it is called. Rejects if the server cannot be asked; what has arrived stays. */
  return (): Promise<void> => {
    again = true;
    running ??= (async () => {
      try {
        while (again) {
          again = false;
          await unlessBusy(catchUp);
        }
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

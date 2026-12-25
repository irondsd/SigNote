/** A clock the test moves by hand. Only `Date` is replaced: the database driver needs its timers to run. */
export function useManualClock(start = '2026-01-01T00:00:00Z') {
  jest.useFakeTimers({
    now: new Date(start),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}

export const advance = (ms: number) => jest.setSystemTime(Date.now() + ms);

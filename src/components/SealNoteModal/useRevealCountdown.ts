import { useCallback, useEffect, useState } from 'react';

const REVEAL_SECONDS = 60;

/** `outOf` is the full length of the countdown, for drawing how much is left. */
export type RevealTime = { seconds: number; outOf: number };

/**
 * How long an open Seal stays readable before it is hidden again. Time doesn't
 * pass while `paused`. `onExpire` must be a stable callback.
 */
export function useRevealCountdown({ paused, onExpire }: { paused: boolean; onExpire: () => void }) {
  const [remaining, setRemaining] = useState<RevealTime | null>(null);

  useEffect(() => {
    if (!remaining || paused) return;
    const timer = setInterval(() => {
      if (remaining.seconds > 1) {
        setRemaining({ ...remaining, seconds: remaining.seconds - 1 });
      } else {
        setRemaining(null);
        onExpire();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [remaining, paused, onExpire]);

  const start = useCallback(() => setRemaining({ seconds: REVEAL_SECONDS, outOf: REVEAL_SECONDS }), []);
  const stop = useCallback(() => setRemaining(null), []);
  const addMinute = useCallback(
    () =>
      setRemaining((current) => {
        const seconds = (current?.seconds ?? 0) + REVEAL_SECONDS;
        return { seconds, outOf: seconds };
      }),
    [],
  );

  return { remaining, start, stop, addMinute };
}

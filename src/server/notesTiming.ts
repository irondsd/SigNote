import { AsyncLocalStorage } from 'node:async_hooks';

type Stage = 'auth' | 'session_db' | 'begin' | 'account_lock' | 'notes_sql' | 'total';
const timings = new AsyncLocalStorage<Map<Stage, number>>();

// Fixed metric names only. Never emit request parameters, identifiers or SQL.
export function startTiming(stage: Stage) {
  const metrics = timings.getStore();
  if (!metrics) return;
  const start = performance.now();
  return () => metrics.set(stage, performance.now() - start);
}

export function timeNotesRequest(run: () => Promise<Response>) {
  const metrics = new Map<Stage, number>();
  return timings.run(metrics, async () => {
    const finish = startTiming('total');
    const response = await run();
    finish?.();
    response.headers.set(
      'Server-Timing',
      Array.from(metrics, ([name, ms]) => `${name};dur=${ms.toFixed(2)}`).join(', '),
    );
    return response;
  });
}

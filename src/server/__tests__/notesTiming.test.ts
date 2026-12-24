import { startTiming, timeNotesRequest } from '../notesTiming';

test('overlapping requests keep their own measurements and preserve existing headers', async () => {
  const run = (stage: 'auth' | 'notes_sql') =>
    timeNotesRequest(async () => {
      await Promise.resolve();
      const finish = startTiming(stage);
      await Promise.resolve();
      finish?.();
      return new Response(null, { headers: { 'Cache-Control': 'private, no-store' } });
    });
  const [first, second] = await Promise.all([run('auth'), run('notes_sql')]);
  expect(first.headers.get('Server-Timing')).toMatch(/^auth;dur=\d+\.\d{2}, total;dur=\d+\.\d{2}$/);
  expect(second.headers.get('Server-Timing')).toMatch(/^notes_sql;dur=\d+\.\d{2}, total;dur=\d+\.\d{2}$/);
  expect(first.headers.get('Cache-Control')).toBe('private, no-store');
  expect(startTiming('auth')).toBeUndefined();
});

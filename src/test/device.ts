import { pullChanges, type SyncChange, type SyncPage } from '@/controllers/sync';

/**
 * A device that knows only what the change feed tells it, and follows it the
 * way the app is to: a full download replaces what it has once it is complete.
 */
export function makeDevice(userId: string) {
  let rows = new Map<string, SyncChange>();
  let incoming: Map<string, SyncChange> | null = null;
  let cursor: string | null = null;

  const device = {
    resets: 0,
    /** One page. Returns whether there is more. */
    async pull(limits = { rows: 3, bytes: 1_000 }): Promise<SyncPage> {
      const page = await pullChanges(userId, cursor, limits);
      if (page.reset) {
        incoming = new Map();
        device.resets++;
      }
      const target = incoming ?? rows;
      for (const change of page.changes) {
        const key = `${change.kind} ${change.id}`;
        if ('gone' in change) target.delete(key);
        else target.set(key, change);
      }
      cursor = page.cursor;
      if (!page.more && incoming) [rows, incoming] = [incoming, null];
      return page;
    },
    async catchUp(limits?: { rows: number; bytes: number }) {
      while ((await device.pull(limits)).more);
      return device;
    },
    /** What it shows: no note whose time is up, no tag it does not know. */
    shows() {
      const shown: Record<string, unknown> = {};
      for (const [key, change] of [...rows].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if ('tag' in change) shown[key] = change.tag;
        if (!('note' in change)) continue;
        // Which attachments a body mentions is between the browser and the server.
        const { fileIds: _fileIds, ...note } = change.note;
        if (note.expiresAt && note.expiresAt <= new Date()) continue;
        shown[key] = { ...note, tags: note.tags.filter((id) => rows.has(`tag ${id}`)) };
      }
      return shown;
    },
  };
  return device;
}

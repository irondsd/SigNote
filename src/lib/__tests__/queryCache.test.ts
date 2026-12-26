import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { filterOut, patchInPlace, sortTierList, type Snapshot, type WithId } from '@/lib/queryCache';

type TestNote = WithId & { title: string };

function makePages(items: TestNote[][]): InfiniteData<TestNote[]> {
  return { pages: items, pageParams: items.map((_, i) => i) };
}

function makeSnapshot(view: string, items: TestNote[][]): Snapshot<TestNote> {
  return [['notes', 'user1', view], makePages(items)];
}

describe('queryCache helpers', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient();
  });

  afterEach(() => {
    qc.clear();
  });

  describe('filterOut', () => {
    it('removes item by id across all pages', () => {
      const snapshots: Snapshot<TestNote>[] = [
        makeSnapshot('active', [
          [
            { _id: '1', archived: false, title: 'a' },
            { _id: '2', archived: false, title: 'b' },
          ],
          [{ _id: '3', archived: false, title: 'c' }],
        ]),
      ];

      qc.setQueryData(snapshots[0][0], snapshots[0][1]);
      filterOut(qc, snapshots, '2');

      const data = qc.getQueryData<InfiniteData<TestNote[]>>(snapshots[0][0]);
      expect(data!.pages[0]).toHaveLength(1);
      expect(data!.pages[0][0]._id).toBe('1');
      expect(data!.pages[1]).toHaveLength(1);
    });

    it('does nothing when id not found', () => {
      const snapshots: Snapshot<TestNote>[] = [makeSnapshot('active', [[{ _id: '1', archived: false, title: 'a' }]])];

      qc.setQueryData(snapshots[0][0], snapshots[0][1]);
      filterOut(qc, snapshots, 'nonexistent');

      const data = qc.getQueryData<InfiniteData<TestNote[]>>(snapshots[0][0]);
      expect(data!.pages[0]).toHaveLength(1);
    });
  });

  describe('patchInPlace', () => {
    it('patches matching item', () => {
      const snapshots: Snapshot<TestNote>[] = [makeSnapshot('active', [[{ _id: '1', archived: false, title: 'old' }]])];

      qc.setQueryData(snapshots[0][0], snapshots[0][1]);
      patchInPlace(qc, snapshots, '1', { title: 'updated' });

      const data = qc.getQueryData<InfiniteData<TestNote[]>>(snapshots[0][0]);
      expect(data!.pages[0][0].title).toBe('updated');
      expect(data!.pages[0][0]._id).toBe('1');
    });

    it('leaves non-matching items untouched', () => {
      const snapshots: Snapshot<TestNote>[] = [
        makeSnapshot('active', [
          [
            { _id: '1', archived: false, title: 'a' },
            { _id: '2', archived: false, title: 'b' },
          ],
        ]),
      ];

      qc.setQueryData(snapshots[0][0], snapshots[0][1]);
      patchInPlace(qc, snapshots, '1', { title: 'patched' });

      const data = qc.getQueryData<InfiniteData<TestNote[]>>(snapshots[0][0]);
      expect(data!.pages[0][1].title).toBe('b');
    });
  });

  describe('sortTierList', () => {
    it('sorts a returned note below pinned notes and above the rest', () => {
      type Sortable = TestNote & { pinned?: boolean; position: number };
      const items: Sortable[] = [
        { _id: 'new', archived: false, title: 'new', position: 3000 },
        { _id: 'pin', archived: false, title: 'pin', position: 2000, pinned: true },
        {
          _id: 'back',
          archived: true,
          snoozedUntil: new Date(Date.now() - 86_400_000).toISOString(),
          title: 'back',
          position: 1000,
        },
      ];
      const ids = sortTierList(makePages([items])).pages[0].map((n) => n._id);
      expect(ids).toEqual(['pin', 'back', 'new']);
    });
  });
});

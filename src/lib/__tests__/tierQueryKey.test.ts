import { readTierQueryKey, tierQueryKey, viewLabel } from '@/lib/tierQueryKey';

describe('viewLabel', () => {
  it('returns "all" when archived is undefined', () => {
    expect(viewLabel(undefined)).toBe('all');
  });

  it('returns "archived" when archived is true', () => {
    expect(viewLabel(true)).toBe('archived');
  });

  it('returns "active" when archived is false', () => {
    expect(viewLabel(false)).toBe('active');
  });
});

describe('readTierQueryKey', () => {
  const read = (filters: Parameters<typeof tierQueryKey>[2]) =>
    readTierQueryKey(tierQueryKey('notes', 'user', filters));

  it('recognises a plain view', () => {
    expect(read({ archived: true })).toEqual({
      view: 'archived',
      search: '',
      isSearch: false,
      isFiltered: false,
      tagFilter: null,
    });
  });

  it('treats a search as filtered, ignoring surrounding whitespace', () => {
    expect(read({ search: 'milk' })).toMatchObject({ search: 'milk', view: 'all', isSearch: true, isFiltered: true });
    expect(read({ search: '   ' })).toMatchObject({ isSearch: false, isFiltered: false });
  });

  it('treats a tag filter as filtered but not as a search', () => {
    expect(read({ archived: false, tags: ['b', 'a'], tagMode: 'and' })).toEqual({
      view: 'active',
      search: '',
      isSearch: false,
      isFiltered: true,
      tagFilter: { mode: 'and', tags: ['a', 'b'] },
    });
  });
});

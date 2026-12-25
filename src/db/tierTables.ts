import type { PgTableWithColumns, TableConfig } from 'drizzle-orm/pg-core';

import type {
  noteTags,
  notes,
  noteVersions,
  sealNotes,
  sealNoteTags,
  sealNoteVersions,
  secretNotes,
  secretNoteTags,
  secretNoteVersions,
} from './schema';

type AnyConfiguredTable = { _: { config: TableConfig } };
type ConfigOf<T extends AnyConfiguredTable> = T['_']['config'];

/** `T` as seen without the named columns. */
type WithoutColumns<T extends AnyConfiguredTable, K extends keyof ConfigOf<T>['columns']> = PgTableWithColumns<{
  name: string;
  schema: undefined;
  dialect: 'pg';
  columns: Omit<ConfigOf<T>['columns'], K>;
}>;

/**
 * The three tiers' tables differ only in their content columns. The repo works
 * on these views of them, which expose the shared columns and leave content out
 * — so nothing generic can touch a content column by name.
 */
export type TierHeadTable = WithoutColumns<typeof notes, 'content'>;
export type TierVersionTable = WithoutColumns<typeof noteVersions, 'content'>;
export type TierTagTable = typeof noteTags;

export type AnyHeadTable = typeof notes | typeof secretNotes | typeof sealNotes;
export type AnyVersionTable = typeof noteVersions | typeof secretNoteVersions | typeof sealNoteVersions;
export type AnyTagTable = typeof noteTags | typeof secretNoteTags | typeof sealNoteTags;

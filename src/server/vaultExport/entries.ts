import { AsyncLocalStorage } from 'node:async_hooks';
import { and, asc, eq, inArray } from 'drizzle-orm';

import { getDb } from '@/db/client';
import { withVaultRead } from '@/db/encryptionState';
import {
  encryptionProfiles,
  fileAttachments,
  vaultExportItems,
  type VaultExportCategory,
  type VaultExportItemKind,
} from '@/db/schema';
import { ARCHIVE_PATH, CATEGORY_KIND } from '@/lib/vaultBackup/categories';
import { VAULT_EXPORT_CATEGORIES } from '@/lib/vaultBackup/exportTypes';
import { chunkSource, readableStreamFromChunks } from '@/lib/vaultBackup/stream';
import { digest } from '@/server/rotation/contracts';
import { streamFromS3 } from '@/server/storage/s3';
import { captureAttachment, captureTags } from './capture';
import { VaultExportError } from './errors';
import { withActiveExport } from './operation';
import { byteLength, jsonDocument, jsonLine, profileDocument, renderCategory } from './render';

/**
 * Serves an export's entries. Every row is rendered again as it is sent and
 * compared with the digest `beginVaultExport` recorded, so an archive can never
 * mix two states of the vault.
 */

const PAGE_SIZE = 25;

type ExportItem = typeof vaultExportItems.$inferSelect;

/** The planned items of one kind, a page at a time, each page under its own fence. */
async function* itemPages(
  userId: string,
  operationId: string,
  kind: VaultExportItemKind,
): AsyncGenerator<ExportItem[]> {
  for (let offset = 0; ;) {
    const page = await withActiveExport(userId, operationId, (db) =>
      db
        .select()
        .from(vaultExportItems)
        .where(and(eq(vaultExportItems.exportId, operationId), eq(vaultExportItems.kind, kind)))
        .orderBy(asc(vaultExportItems.ordinal))
        .limit(PAGE_SIZE)
        .offset(offset),
    );
    if (!page.length) return;
    yield page;
    offset += page.length;
  }
}

/** Pairs each planned item with its current row, which must not have changed. */
function unchanged<T>(page: ExportItem[], current: Map<string, T>, currentDigest: (value: T) => string): T[] {
  return page.map((item) => {
    const value = current.get(item.resourceId);
    if (value === undefined || currentDigest(value) !== item.sourceDigest) throw new VaultExportError('VAULT_CHANGED');
    return value;
  });
}

const resourceIds = (page: ExportItem[]) => page.map((item) => item.resourceId);

async function* recordLines(userId: string, operationId: string, category: VaultExportCategory) {
  for await (const page of itemPages(userId, operationId, CATEGORY_KIND[category])) {
    const { records } = await withVaultRead(userId, () => renderCategory(getDb(), userId, category, resourceIds(page)));
    const lines = unchanged(
      page,
      new Map(records.map((record) => [record.id, record])),
      (record) => record.sourceDigest,
    ).map((record) => record.line);
    if (lines.some((line, index) => line.byteLength !== page[index].bytes)) throw new VaultExportError('VAULT_CHANGED');
    yield* lines;
  }
}

async function renderTags(userId: string, operationId: string) {
  const rendered: Awaited<ReturnType<typeof captureTags>> = [];
  for await (const page of itemPages(userId, operationId, 'tag')) {
    const current = await withVaultRead(userId, () => captureTags(getDb(), userId, resourceIds(page)));
    rendered.push(...unchanged(page, new Map(current.map((tag) => [tag.sourceId, tag])), digest));
  }
  return jsonDocument(rendered);
}

async function renderAttachmentIndex(userId: string, operationId: string) {
  const lines: Uint8Array[] = [];
  for await (const page of itemPages(userId, operationId, 'attachment')) {
    const rows = await withVaultRead(userId, () =>
      getDb()
        .select()
        .from(fileAttachments)
        .where(and(eq(fileAttachments.userId, userId), inArray(fileAttachments.id, resourceIds(page)))),
    );
    const current = new Map(rows.map((row) => [row.id, captureAttachment(row)]));
    for (const { portable } of unchanged(page, current, ({ internal }) => digest(internal)))
      lines.push(jsonLine(portable));
  }
  return lines;
}

/**
 * The response body is pulled after the route handler has returned, outside
 * the request's AsyncLocalStorage context. Without re-entering it every later
 * page's `withVaultRead` sees no request generation, and a rotated vault
 * (generation > 0) fails with GENERATION_MISMATCH mid-body. The snapshot is
 * taken here, synchronously, not inside the generator, whose body only runs
 * once the stream first pulls.
 */
function inRequestContext<T>(source: AsyncGenerator<T>): AsyncGenerator<T> {
  const run = AsyncLocalStorage.snapshot();
  return (async function* () {
    let completed = false;
    try {
      for (;;) {
        const result = await run(() => source.next());
        if (result.done) {
          completed = true;
          return;
        }
        yield result.value;
      }
    } finally {
      if (!completed) await run(() => source.return(undefined));
    }
  })();
}

const streamOf = (body: Uint8Array[]) => ({
  size: byteLength(body),
  stream: readableStreamFromChunks(chunkSource(body)),
});

export async function getVaultExportEntry(userId: string, operationId: string, entry: string) {
  const operation = await withActiveExport(userId, operationId, async (_db, active) => active);
  const { entrySizes, profileId, profileDigest } = operation;

  if (entry === 'profile') {
    if (entrySizes[ARCHIVE_PATH.profile] === undefined || !profileId || !profileDigest)
      throw new VaultExportError('NOT_FOUND');
    const [profile] = await withVaultRead(userId, () =>
      getDb().select().from(encryptionProfiles).where(eq(encryptionProfiles.id, profileId)),
    );
    const document = profile && profileDocument(profile);
    if (!document || digest(document) !== profileDigest) throw new VaultExportError('VAULT_CHANGED');
    return streamOf([jsonDocument(document)]);
  }

  if (entry === 'tags') {
    const body = streamOf([await renderTags(userId, operationId)]);
    if (body.size !== entrySizes[ARCHIVE_PATH.tags]) throw new VaultExportError('VAULT_CHANGED');
    return body;
  }

  if (entry === 'attachment-index') {
    const body = streamOf(await renderAttachmentIndex(userId, operationId));
    if (body.size !== entrySizes[ARCHIVE_PATH.attachmentIndex]) throw new VaultExportError('VAULT_CHANGED');
    return body;
  }

  const category = VAULT_EXPORT_CATEGORIES.find((candidate) => candidate === entry);
  if (!category || !operation.selection[category]) throw new VaultExportError('NOT_FOUND');
  // Render the first page before answering. A change caught there is then a
  // 409 the reader can explain, not a connection dropped before any headers.
  const lines = inRequestContext(recordLines(userId, operationId, category));
  const first = await lines.next();
  return {
    size: entrySizes[ARCHIVE_PATH.records(category)],
    stream: readableStreamFromChunks(
      (async function* () {
        if (first.done) return;
        yield first.value;
        yield* lines;
      })(),
    ),
  };
}

export async function getVaultExportAttachment(userId: string, operationId: string, attachmentId: string) {
  const source = await withActiveExport(userId, operationId, async (db) => {
    const [item] = await db
      .select()
      .from(vaultExportItems)
      .where(
        and(
          eq(vaultExportItems.exportId, operationId),
          eq(vaultExportItems.kind, 'attachment'),
          eq(vaultExportItems.resourceId, attachmentId),
        ),
      )
      .limit(1);
    const [row] = await db
      .select()
      .from(fileAttachments)
      .where(and(eq(fileAttachments.userId, userId), eq(fileAttachments.id, attachmentId)))
      .limit(1);
    if (!item || !row) throw new VaultExportError('NOT_FOUND');
    if (digest(captureAttachment(row).internal) !== item.sourceDigest || row.size !== item.bytes)
      throw new VaultExportError('VAULT_CHANGED');
    return { size: row.size, key: row.s3Key };
  });
  // Never hold the account transaction while waiting on an object-store body.
  // The immutable key and expected length were fenced immediately above.
  const object = await streamFromS3(source.key);
  if (object.contentLength !== undefined && object.contentLength !== source.size)
    throw new VaultExportError('VAULT_CHANGED');
  return { size: source.size, body: object.body };
}

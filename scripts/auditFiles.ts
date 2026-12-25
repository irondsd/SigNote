/**
 * Compares the attachment bucket with the database: which stored objects belong
 * to nothing, which files miss their object, and what state the rest are in.
 *
 * It only reads. The database session is a read-only transaction, and the one
 * storage request it makes is the listing. Nothing in the app should leave an
 * object without a row, so anything it lists as unknown is from before that was
 * so, or was put there by something else.
 *
 *   bun run audit:files                        # .env.local
 *   AUDIT_ENV=.env.prod bun run audit:files    # needs the AWS_* variables too
 *
 * Exits with 1 when something does not match.
 */
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { config } from 'dotenv';
import postgres from 'postgres';

import { objectStorage } from '../src/server/storage/client';

const envFile = process.env.AUDIT_ENV ?? '.env.local';
config({ path: envFile, override: true });
for (const name of ['DATABASE_URL', 'AWS_S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
  if (!process.env[name]) throw new Error(`Missing ${name}: not in ${envFile}, nor in the environment`);
}
const databaseUrl = process.env.DATABASE_URL!;
const { client: storage, bucket } = objectStorage();
console.log(`database → ${new URL(databaseUrl).host}, bucket → ${bucket} (${envFile})\n`);

type FileRow = {
  id: string;
  s3_key: string;
  size: number;
  note_id: string | null;
  uploading: boolean;
  deleted_at: Date | null;
  storage_deleted_at: Date | null;
};

async function listObjects() {
  const objects = new Map<string, { size: number; modified?: Date }>();
  let ContinuationToken: string | undefined;
  do {
    const page = await storage.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken }));
    for (const { Key, Size, LastModified } of page.Contents ?? []) {
      if (Key) objects.set(Key, { size: Size ?? 0, modified: LastModified });
    }
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  return objects;
}

async function readDatabase() {
  const sql = postgres(databaseUrl, { max: 1, prepare: false });
  try {
    return await sql.begin('read only', async (tx) => ({
      files: await tx<FileRow[]>`select * from file_attachments`,
      // Objects an operation in progress has written, or has yet to clean up.
      temporary: await tx<{ key: string }[]>`
        select object_key as key from rotation_cleanup
        union select file_grant->>'key' from rotation_items where file_grant is not null
        union select stage_key from vault_import_items where stage_key is not null
      `,
    }));
  } finally {
    await sql.end();
  }
}

// The bucket first: an object uploaded meanwhile then has a row without being
// listed, which is reported as missing, and never one that looks like garbage.
const objects = await listObjects();
const { files, temporary } = await readDatabase();

const stateOf = (file: FileRow) =>
  file.uploading
    ? 'being uploaded'
    : file.deleted_at
      ? 'queued for deletion'
      : file.note_id
        ? 'in use'
        : 'not saved yet';
const stored = files.filter((file) => !file.storage_deleted_at);
const known = new Set([...stored.map((file) => file.s3_key), ...temporary.map(({ key }) => key)]);
const unknown = [...objects].filter(([key]) => !known.has(key));
// A queued file may be gone already, and an upload may not have arrived.
const missing = stored.filter((file) => !objects.has(file.s3_key) && !file.uploading && !file.deleted_at);

const summary = new Map<string, { files: number; bytes: number }>();
const count = (state: string, bytes: number) => {
  const total = summary.get(state) ?? { files: 0, bytes: 0 };
  summary.set(state, { files: total.files + 1, bytes: total.bytes + bytes });
};
for (const file of stored) count(stateOf(file), file.size);
for (const { key } of temporary) {
  const object = objects.get(key);
  if (object && !stored.some((file) => file.s3_key === key)) count('temporary', object.size);
}
for (const [, { size }] of unknown) count('UNKNOWN', size);
console.table(Object.fromEntries(summary));

if (unknown.length > 0) {
  console.log(`\n${unknown.length} stored objects belong to nothing:`);
  for (const [key, { size, modified }] of unknown) console.log(`  ${key}  ${size} B  ${modified?.toISOString() ?? ''}`);
}
if (missing.length > 0) {
  console.log(`\n${missing.length} files have no stored object:`);
  for (const file of missing) console.log(`  ${file.id}  ${file.s3_key}`);
}
if (unknown.length === 0 && missing.length === 0) console.log('\nEverything matches.');
process.exitCode = unknown.length > 0 || missing.length > 0 ? 1 : 0;

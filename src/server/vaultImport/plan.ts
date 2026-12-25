import type { VaultImportAction, VaultImportCounts } from '@/db/schema';
import { TIERS, type Tier } from '@/lib/tiers';
import { KIND_CATEGORY } from '@/lib/vaultBackup/categories';
import { portableAttachmentSchema, portableTagSchema, vaultImportRecordSchemas } from '@/lib/vaultBackup/importSchemas';
import type {
  PortableAttachment,
  PortableAuthenticator,
  PortableTag,
  PortableTierRecord,
  VaultImportStagedRecord,
} from '@/lib/vaultBackup/importTypes';
import { digest } from '@/server/rotation/contracts';
import { VaultImportError } from './errors';
import { countKeys, type ImportItem, type ImportOperation, type RecordCategory } from './operation';

/** Everything a commit writes, read back from the staged items. */
export type Plan = {
  tags: PortableTag[];
  tiers: Record<Tier, VaultImportStagedRecord<PortableTierRecord>[]>;
  authenticators: VaultImportStagedRecord<PortableAuthenticator>[];
  /** Every archived attachment, by id. */
  attachments: Map<string, { value: PortableAttachment; item: ImportItem }>;
  /** Staged (uploaded and verified) attachment ids. */
  uploaded: Set<string>;
  summary: Record<RecordCategory, Record<VaultImportAction, number>>;
};

function tally(staged: VaultImportStagedRecord[]) {
  const actions: Record<VaultImportAction, number> = { insert: 0, replace: 0, copy: 0 };
  for (const { action } of staged) actions[action]++;
  return actions;
}

/** A staged payload, checked again: against its schema, and against the digest taken when it arrived. */
function restored<T>(schema: { parse: (value: unknown) => T }, item: ImportItem): T {
  const value = schema.parse(item.payload);
  if (digest(value) !== item.sourceDigest) throw new VaultImportError('INVALID_ARCHIVE');
  return value;
}

function stagedAs<T>(item: ImportItem, record: T): VaultImportStagedRecord<T> {
  if (!item.action) throw new VaultImportError('INVALID_ARCHIVE');
  if (item.pendingHistory) throw new VaultImportError('INCOMPLETE');
  if ((item.action === 'replace') !== (item.expectedDigest !== null)) throw new VaultImportError('INVALID_ARCHIVE');
  return { action: item.action, expected: item.expectedDigest, record };
}

/** Reads the staged items into a plan and checks that it is whole and consistent. */
export function validatePlan(operation: ImportOperation, items: ImportItem[]): Plan {
  const expected = operation.expectedCounts;
  if (!expected || operation.verifiedAttachmentBytes !== operation.expectedAttachmentBytes)
    throw new VaultImportError('INCOMPLETE');

  const archivedTags: Plan['tags'] = [];
  const tiers: Plan['tiers'] = { notes: [], secrets: [], seals: [] };
  const authenticators: Plan['authenticators'] = [];
  const attachments: Plan['attachments'] = new Map();
  const uploaded: Plan['uploaded'] = new Set();
  for (const item of items) {
    if (item.kind === 'tag') {
      archivedTags.push(restored(portableTagSchema, item));
      continue;
    }
    if (item.kind === 'attachment') {
      const value = restored(portableAttachmentSchema, item);
      attachments.set(value.id, { value, item });
      if (item.fileVerified) uploaded.add(value.id);
      continue;
    }
    const category = KIND_CATEGORY[item.kind];
    if (item.action === 'copy' && (category === 'seals' || category === 'authenticators'))
      throw new VaultImportError('INVALID_ARCHIVE');
    if (category === 'authenticators')
      authenticators.push(stagedAs(item, restored(vaultImportRecordSchemas.authenticators, item)));
    else tiers[category].push(stagedAs(item, restored<PortableTierRecord>(vaultImportRecordSchemas[category], item)));
  }

  const counts: VaultImportCounts = {
    notes: tiers.notes.length,
    secrets: tiers.secrets.length,
    seals: tiers.seals.length,
    authenticators: authenticators.length,
    attachments: uploaded.size,
  };
  if (countKeys(counts).some((key) => counts[key] !== expected[key])) throw new VaultImportError('INCOMPLETE');

  const plan: Plan = {
    tags: archivedTags,
    tiers,
    authenticators,
    attachments,
    uploaded,
    summary: {
      notes: tally(tiers.notes),
      secrets: tally(tiers.secrets),
      seals: tally(tiers.seals),
      authenticators: tally(authenticators),
    },
  };
  assertReferences(plan);
  return plan;
}

/** Every tag and attachment a record names is in the archive, and every upload has an owner in the plan. */
function assertReferences(plan: Plan) {
  const tagIds = new Set(plan.tags.map((tag) => tag.sourceId));
  const stagedOwners = new Set<string>();
  for (const category of TIERS)
    for (const { record } of plan.tiers[category]) {
      stagedOwners.add(`${category}:${record.id}`);
      if (record.tagRefs.some((tagId) => !tagIds.has(tagId))) throw new VaultImportError('INVALID_ARCHIVE');
      for (const attachmentId of record.attachmentRefs) {
        const owner = plan.attachments.get(attachmentId)?.value.owner;
        if (owner?.recordId !== record.id || owner.category !== category) throw new VaultImportError('INVALID_ARCHIVE');
      }
    }
  // Uploading an attachment whose record stays as it is would stage an object
  // with nothing to own it.
  for (const id of plan.uploaded) {
    const { owner } = plan.attachments.get(id)!.value;
    if (!stagedOwners.has(`${owner.category}:${owner.recordId}`)) throw new VaultImportError('INVALID_ARCHIVE');
  }
}

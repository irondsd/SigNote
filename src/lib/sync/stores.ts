import { openOtpOutbox } from '@/lib/otp/outbox';
import { openSyncDatabase } from './database';
import { openFileStore } from './files';
import { openOutbox } from './outbox';
import { openReplica } from './replica';

/** The app's one database, with what has not been sent and the copy of what the server has. */
export const SYNC_NAME = 'signote-sync';

const database = openSyncDatabase(SYNC_NAME);
export const outbox = openOutbox(database);
export const replica = openReplica(database);
export const files = openFileStore(database);
export const otpOutbox = openOtpOutbox(database);

/** Deletes the copy of what the server has, of one account or everyone's. What has not been sent stays. */
export async function forgetCopy(userId?: string): Promise<void> {
  await Promise.all([replica.clear(userId), files.clearCopies(userId)]);
}

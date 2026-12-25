import { openSyncDatabase } from './database';
import { openOutbox } from './outbox';
import { openReplica } from './replica';

/** The app's one database, with what has not been sent and the copy of what the server has. */
export const SYNC_NAME = 'signote-sync';

const database = openSyncDatabase(SYNC_NAME);
export const outbox = openOutbox(database);
export const replica = openReplica(database);

const PREFIX = 'temp-';

/** The placeholder id of an optimistic row, until the server's answer replaces it. */
export const createTempId = () => `${PREFIX}${crypto.randomUUID()}`;

/** Whether the row is still optimistic: the server can't be asked about it yet. */
export const isTempId = (id: string) => id.startsWith(PREFIX);

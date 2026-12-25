/**
 * An in-memory stand-in for the attachment bucket:
 *
 *   jest.mock('@/server/storage/s3', () => jest.requireActual('@/test/objectStore').s3);
 */
export const objects = new Map<string, number>();

type Faults = {
  /** Fails uploads or deletes until cleared. */
  upload: boolean;
  delete: boolean;
  /** Runs once an object is written, before the caller hears about it. */
  afterUpload?: () => Promise<unknown>;
};
export const faults: Faults = { upload: false, delete: false };

export const s3 = {
  uploadToS3: async (key: string, body: Buffer) => {
    if (faults.upload) throw new Error('Storage unavailable');
    objects.set(key, body.length);
    await faults.afterUpload?.();
  },
  deleteFromS3: async (key: string) => {
    if (faults.delete) throw new Error('Storage unavailable');
    objects.delete(key);
  },
};

export function resetObjectStore() {
  objects.clear();
  Object.assign(faults, { upload: false, delete: false, afterUpload: undefined });
}

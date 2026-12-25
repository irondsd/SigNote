import { objectStorage } from '@/server/storage/client';
import { createRotationObjectStore } from './objectStore';
import { createRotationService } from './service';

let service: ReturnType<typeof createRotationService> | undefined;

/** No test faults are accepted from environment or RPC. */
export function getRotationService() {
  if (!service) {
    const { client, bucket } = objectStorage();
    service = createRotationService({ storage: createRotationObjectStore(client, bucket) });
  }
  return service;
}

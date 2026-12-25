import { objectStorage } from '@/server/storage/client';
import { createVaultImportObjectStore } from './objectStore';
import { createVaultImportService } from './service';

let service: ReturnType<typeof createVaultImportService> | undefined;

export function getVaultImportService() {
  if (!service) {
    const { client, bucket } = objectStorage();
    service = createVaultImportService({ storage: createVaultImportObjectStore(client, bucket) });
  }
  return service;
}

import dynamic from 'next/dynamic';

/** Version history is opened rarely, so it stays out of the note modals' chunk. */
export const LazyVersionHistoryModal = dynamic(
  () => import('./VersionHistoryModal').then((module) => module.VersionHistoryModal),
  { ssr: false },
);

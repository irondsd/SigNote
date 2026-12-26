import Link from 'next/link';
import type { ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';

import type { VaultExportSelection, VaultExportSummary } from '@/lib/vaultBackup/exportTypes';
import s from './page.module.scss';

export type Obstacle = 'disabled' | 'no-profile' | 'no-vault-id' | 'rotating';

/** What stands between this selection and an export. Notes alone need no encryption, so only the gate can stop them. */
export function findObstacle(summary: VaultExportSummary, selection: VaultExportSelection): Obstacle | null {
  if (!summary.available) return 'disabled';
  if (!selection.secrets && !selection.seals && !selection.authenticators) return null;
  if (!summary.profileExists) return 'no-profile';
  if (!summary.vaultKeyId) return 'no-vault-id';
  return summary.rotationInProgress ? 'rotating' : null;
}

const EXPLANATION: Record<Obstacle, ReactNode> = {
  disabled: 'Portable vault export is currently unavailable.',
  'no-profile': 'Set up vault encryption before including Secrets, Seals or Authenticator.',
  'no-vault-id': (
    <>
      Unlock your vault once to create its portable identity.{' '}
      <Link href="/secrets" target="_blank" rel="noreferrer">
        Open Secrets to unlock
      </Link>
      , then return and refresh.
    </>
  ),
  rotating: 'Finish or cancel key rotation before exporting encrypted data.',
};

export const ObstacleNotice = ({ obstacle }: { obstacle: Obstacle }) => <Notice>{EXPLANATION[obstacle]}</Notice>;

export function Notice({ children }: { children: ReactNode }) {
  return (
    <div className={s.notice} role="status">
      <ShieldAlert aria-hidden="true" />
      <div>
        <p>{children}</p>
      </div>
    </div>
  );
}

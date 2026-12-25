import Link from 'next/link';
import { ShieldOff, Trash2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useProfile } from '@/hooks/useProfile';
import { ActionRow, Unavailable } from './ActionRow';
import s from './page.module.scss';

export function DangerZoneCard() {
  const { data: profile } = useProfile();
  const hasProfile = !!profile?.hasEncryptionProfile;
  return (
    <Card className={s.dangerCard}>
      <CardHeader>
        <CardTitle className={s.dangerTitle}>Danger Zone</CardTitle>
      </CardHeader>
      <CardContent className={s.dangerBody}>
        <ActionRow
          label="Erase encryption profile"
          description="Permanently deletes your encryption profile, all secrets and seals, and all synced Authenticator credentials. This cannot be recovered."
        >
          <Unavailable reason={hasProfile ? null : 'No encryption profile set up'}>
            <Link href="/erase-encryption">
              <Button data-testid="erase-profile-btn" variant="destructive" size="sm" disabled={!hasProfile}>
                <ShieldOff size={14} />
                Erase
              </Button>
            </Link>
          </Unavailable>
        </ActionRow>

        <div className={s.divider} />

        <ActionRow
          label="Delete account"
          description="Permanently deletes your account and all associated data, including notes, secrets, seals, and Authenticator credentials."
        >
          <Link href="/erase">
            <Button variant="destructive" size="sm">
              <Trash2 size={14} />
              Delete
            </Button>
          </Link>
        </ActionRow>
      </CardContent>
    </Card>
  );
}

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Download, KeyRound, LifeBuoy, RefreshCw, ShieldCheck, ShieldOff, type LucideIcon } from 'lucide-react';

import { NotAvailable } from '@/components/NotAvailable/NotAvailable';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useAvailability } from '@/hooks/useAvailability';
import { useProfile } from '@/hooks/useProfile';
import { useRotationAvailability } from '@/hooks/useRotationAvailability';
import { ActionRow, Unavailable } from './ActionRow';
import { formatDate } from './formatDate';
import s from './page.module.scss';

function EncryptionStatus({ setUpAt }: { setUpAt: string | null | undefined }) {
  return (
    <div className={s.encryptionStatus}>
      {setUpAt ? (
        <ShieldCheck size={16} className={s.encryptionSetupIcon} />
      ) : (
        <ShieldOff size={16} className={s.encryptionOffIcon} />
      )}
      <div className={s.encryptionStatusInfo}>
        <span className={s.actionLabel}>Encryption profile</span>
        {setUpAt ? (
          <span className={s.actionDesc}>
            Set up on <strong>{formatDate(setUpAt)}</strong>
          </span>
        ) : (
          <span className={s.actionDesc}>
            Not set up ·{' '}
            <Link href="/secrets" className={s.setupLink}>
              Set up →
            </Link>
          </span>
        )}
      </div>
    </div>
  );
}

function EncryptionStatusSkeleton() {
  return (
    <div className={s.encryptionStatus}>
      <div className={`${s.skeleton} ${s.skeletonIcon}`} />
      <div className={s.encryptionStatusInfo}>
        <div className={`${s.skeleton} ${s.skeletonLabelSm}`} />
        <div className={`${s.skeleton} ${s.skeletonDescSm}`} />
      </div>
    </div>
  );
}

/** Opens one of the pages that work on the encryption profile. */
function ProfileButton({ unavailableReason, href, icon: Icon, children }: ProfileButtonProps) {
  const router = useRouter();
  return (
    <Unavailable reason={unavailableReason}>
      <Button variant="outline" size="sm" disabled={unavailableReason !== null} onClick={() => router.push(href)}>
        <Icon size={14} />
        {children}
      </Button>
    </Unavailable>
  );
}
type ProfileButtonProps = { unavailableReason: string | null; href: string; icon: LucideIcon; children: string };

export function EncryptionCard() {
  const router = useRouter();
  const query = useProfile();
  const { data: profile } = query;
  const availability = useAvailability(query);
  const { data: rotation } = useRotationAvailability();
  const hasProfile = !!profile?.hasEncryptionProfile;
  const unavailableReason = hasProfile
    ? null
    : profile
      ? 'No encryption profile set up'
      : "Your profile hasn't been loaded";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Encryption</CardTitle>
      </CardHeader>
      <CardContent className={s.securityBody}>
        {availability === 'loading' && <EncryptionStatusSkeleton />}
        {availability === 'unavailable' && <NotAvailable compact />}
        {profile && <EncryptionStatus setUpAt={profile.encryptionProfileCreatedAt} />}

        <div className={s.divider} />

        <ActionRow label="Passphrase" description="Change the passphrase used to protect your secrets and seals.">
          <ProfileButton unavailableReason={unavailableReason} href="/change-passphrase" icon={KeyRound}>
            Change
          </ProfileButton>
        </ActionRow>

        <div className={s.divider} />

        {/* Offered when the feature is available, and also whenever an
            operation already exists — turning the feature off must never
            strand an account mid-rotation with no way back to it. */}
        {hasProfile && (rotation?.rotationAvailable || rotation?.rotationInProgress) && (
          <>
            <ActionRow
              label="Encryption keys"
              description={
                rotation.rotationInProgress
                  ? 'A key rotation is in progress. Continue or cancel it.'
                  : 'Replace every encryption key and re-encrypt all of your encrypted data.'
              }
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => router.push('/rotate-keys')}
                data-testid="profile-rotate-keys"
              >
                <RefreshCw size={14} />
                {rotation.rotationInProgress ? 'Continue' : 'Rotate'}
              </Button>
            </ActionRow>

            <div className={s.divider} />
          </>
        )}

        <ActionRow
          label="Backup recovery file"
          description="Download a recovery file so you can regain access if you forget your passphrase."
        >
          <ProfileButton unavailableReason={unavailableReason} href="/backup-recovery" icon={Download}>
            Backup
          </ProfileButton>
        </ActionRow>

        <div className={s.divider} />

        <ActionRow label="Recover access" description="Lost your passphrase? Use a recovery file to regain access.">
          <ProfileButton unavailableReason={unavailableReason} href="/recover" icon={LifeBuoy}>
            Recover
          </ProfileButton>
        </ActionRow>
      </CardContent>
    </Card>
  );
}

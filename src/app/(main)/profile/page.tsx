'use client';

import { Suspense, useEffect, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { ArchiveRestore, Bell, MonitorSmartphone, PackageOpen, Tag as TagIcon } from 'lucide-react';

import { SignInMethods } from '@/components/SignInMethods/SignInMethods';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useProfile } from '@/hooks/useProfile';
import { useTags } from '@/hooks/useTags';
import { useVaultExportAvailability } from '@/hooks/useVaultExportAvailability';
import { ActionRow, Unavailable } from './ActionRow';
import { AuthenticatorCard } from './AuthenticatorCard';
import { DangerZoneCard } from './DangerZoneCard';
import { EncryptionCard } from './EncryptionCard';
import { OverviewCard } from './OverviewCard';
import { SecurityCard } from './SecurityCard';
import { StatisticsCard } from './StatisticsCard';
import { useLinkOutcome } from './useLinkOutcome';
import s from './page.module.scss';

function SimpleCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function SessionsCard() {
  return (
    <SimpleCard title="Sessions">
      <ActionRow
        label="Active sessions"
        description="See where you're signed in and sign out of devices you no longer use."
      >
        <Link href="/sessions">
          <Button variant="outline" size="sm" data-testid="manage-sessions-btn">
            <MonitorSmartphone size={14} />
            Manage
          </Button>
        </Link>
      </ActionRow>
    </SimpleCard>
  );
}

function TagsCard() {
  const { tags, availability } = useTags();
  const count = { loading: '…', unavailable: '—', ready: tags.length }[availability];
  return (
    <SimpleCard title="Tags">
      <ActionRow
        label={
          <>
            Existing tags: <strong data-testid="tags-count">{count}</strong>
          </>
        }
        description="Rename, recolor or remove the tags you use to organize your notes."
      >
        <Link href="/tags">
          <Button variant="outline" size="sm" data-testid="manage-tags-btn">
            <TagIcon size={14} />
            Manage
          </Button>
        </Link>
      </ActionRow>
    </SimpleCard>
  );
}

function NotificationsCard() {
  const { data: profile } = useProfile();
  // `users.email` is only ever set on proof of control, so this is exactly
  // "is there somewhere we could send mail". An identity's own email column
  // isn't — Google reports one whether or not it verified it.
  const hasEmail = Boolean(profile?.email);
  const button = (
    <Button variant="outline" size="sm" disabled={!hasEmail} data-testid="manage-notifications-btn">
      <Bell size={14} />
      Manage
    </Button>
  );
  return (
    <SimpleCard title="Notifications">
      <ActionRow
        label="Email notifications"
        description="Choose which emails SigNote sends you. Sign-in codes are always sent."
      >
        <Unavailable
          reason={hasEmail ? null : profile ? 'No email address on this account' : "Your profile hasn't been loaded"}
        >
          {hasEmail ? <Link href="/notifications">{button}</Link> : button}
        </Unavailable>
      </ActionRow>
    </SimpleCard>
  );
}

/** VAULT_EXPORT_DISABLED hides Export only: a deployment that stops exports
 * must still let people import in. */
function DataPortabilityCard() {
  const { data: vaultExport } = useVaultExportAvailability();
  return (
    <Card data-testid="data-portability-section">
      <CardHeader>
        <CardTitle>Data portability</CardTitle>
      </CardHeader>
      <CardContent className={s.securityBody}>
        {vaultExport?.available && (
          <>
            <ActionRow
              label="Export vault"
              description="Download a portable, password-encrypted copy for backup or migration to another SigNote."
            >
              <Link href="/export">
                <Button variant="outline" size="sm" data-testid="export-vault-btn">
                  <PackageOpen size={14} aria-hidden="true" />
                  Export
                </Button>
              </Link>
            </ActionRow>
            <div className={s.divider} />
          </>
        )}
        <ActionRow
          label="Import vault"
          description="Restore a portable archive, or merge one into this vault. Its password never leaves this browser."
        >
          <Link href="/import">
            <Button variant="outline" size="sm" data-testid="import-vault-btn">
              <ArchiveRestore size={14} aria-hidden="true" />
              Import
            </Button>
          </Link>
        </ActionRow>
      </CardContent>
    </Card>
  );
}

function ProfilePageContent() {
  const { data: session, status } = useSession();
  const router = useRouter();
  useLinkOutcome();

  useEffect(() => {
    if (status === 'unauthenticated') router.replace('/');
  }, [status, router]);

  if (status !== 'authenticated') return null;
  const userId = session.user?.id;

  return (
    <div className={s.container}>
      <div className={s.content}>
        <OverviewCard />
        <StatisticsCard />
        <SecurityCard />
        <SignInMethods />
        <SessionsCard />
        {userId && <AuthenticatorCard userId={userId} />}
        <TagsCard />
        <NotificationsCard />
        <DataPortabilityCard />
        <EncryptionCard />
        <DangerZoneCard />
      </div>
    </div>
  );
}

export default function ProfilePage() {
  return (
    <Suspense fallback={null}>
      <ProfilePageContent />
    </Suspense>
  );
}

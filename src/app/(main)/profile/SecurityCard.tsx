import { ShieldAlert } from 'lucide-react';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  useSecurityPreferences,
  useUpdateSecurityPreferences,
  type SecurityPreferences,
} from '@/hooks/useSecurityPreferences';
import { OfflineCopyRow } from './OfflineCopyRow';
import { PreferenceRow } from './PreferenceRow';
import s from './page.module.scss';

function SecurityPreferenceRows({ security }: { security: SecurityPreferences }) {
  const { mutate: updateSecurity } = useUpdateSecurityPreferences();
  return (
    <>
      <PreferenceRow
        testId="pref-cache-server-share"
        label="Unlock without a network"
        description="Keep part of your encryption key on this device so secrets and seals open while offline."
        moreInfo={
          'Your key is split in two: one half comes from your passphrase, the other is held by the server ' +
          'and normally never touches the device. Turning this on stores that server half locally, so ' +
          'anyone who takes the device only has to guess your passphrase to reach your data — instead of ' +
          'needing your account too. Off by default.'
        }
        checked={security.cacheServerShare}
        onChange={(checked) => updateSecurity({ cacheServerShare: checked })}
      />

      <div className={s.divider} />

      <PreferenceRow
        testId="pref-blur-auth-codes"
        label="Blur Authenticator codes"
        description="Hide codes until you point at the card. Applies to screens with a mouse; a phone shows them as usual."
        moreInfo={
          'Keeps one-time codes out of screenshots, screen shares and the view over your shoulder. ' +
          'Hovering a card reveals its code, and clicking still copies it without revealing anything.'
        }
        checked={security.blurAuthCodes}
        onChange={(checked) => updateSecurity({ blurAuthCodes: checked })}
      />

      {security.cacheServerShare && (
        <p className={`${s.actionDesc} ${s.prefWarning}`} data-testid="cache-server-share-warning">
          <ShieldAlert size={13} /> This account&apos;s key half is stored on every device you sign in from until you
          turn this off.
        </p>
      )}
    </>
  );
}

export function SecurityCard() {
  const { data: security } = useSecurityPreferences();
  return (
    <Card data-testid="security-prefs-section">
      <CardHeader>
        <CardTitle>Security</CardTitle>
      </CardHeader>
      <CardContent className={s.securityPrefsBody}>
        {security ? (
          <SecurityPreferenceRows security={security} />
        ) : (
          <>
            <div className={`${s.skeleton} ${s.skeletonRow}`} />
            <div className={`${s.skeleton} ${s.skeletonRow}`} />
          </>
        )}
        <div className={s.divider} />
        <OfflineCopyRow />
      </CardContent>
    </Card>
  );
}

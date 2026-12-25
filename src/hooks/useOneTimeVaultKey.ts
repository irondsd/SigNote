'use client';

import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';

import { useSecurityPreferences } from '@/hooks/useSecurityPreferences';
import { acquireResumableVaultKey, acquireVaultKeyWithPassphrase } from '@/lib/vaultKey';

/** The vault's key for one action outside the vault, which stays as locked as it was. */
export function useOneTimeVaultKey() {
  const { data: session } = useSession();
  const { data: security } = useSecurityPreferences();
  const userId = session?.user.id;
  const allowed = security?.cacheServerShare;
  /** Undefined until it is known whether an open vault can give the key. */
  const [resumed, setResumed] = useState<CryptoKey | null | undefined>();

  useEffect(() => {
    let active = true;
    void acquireResumableVaultKey({ userId, allowed }).then((key) => active && setResumed(key));
    return () => {
      active = false;
    };
  }, [allowed, userId]);

  return {
    needsPassphrase: resumed === null,
    isReady: resumed !== undefined,
    acquire: async (passphrase: string): Promise<CryptoKey> =>
      resumed ?? (await acquireVaultKeyWithPassphrase(passphrase, { userId, allowed })).mek,
  };
}

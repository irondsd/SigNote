import Link from 'next/link';

import { Button } from '@/components/ui/button';
import s from '../page.module.scss';

export function DoneStep() {
  return (
    <section className={s.section} data-testid="rotation-done">
      <h2 className={s.heading}>Rotation complete</h2>
      <p className={s.body}>
        Your data is now encrypted with the new keys. Use the new passphrase from now on, and keep the recovery file you
        just saved — earlier recovery files no longer open this vault.
      </p>
      <p className={s.hint}>
        Your other devices must sign in, unlock, and set up the Authenticator again. Cleaning up the old encrypted
        copies happens in the background; if that is delayed it does not affect the rotation.
      </p>
      <Button asChild data-testid="rotation-finish">
        <Link href="/secrets">Back to Secrets</Link>
      </Button>
    </section>
  );
}

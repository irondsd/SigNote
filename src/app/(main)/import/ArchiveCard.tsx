import Link from 'next/link';
import { Eye, EyeOff, FileArchive } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import s from './page.module.scss';

type ArchiveCardProps = {
  file: File | null;
  onFileChange: (file: File | null) => void;
  password: string;
  onPasswordChange: (password: string) => void;
  showPassword: boolean;
  onShowPasswordChange: (show: boolean) => void;
  onInspect: () => void;
};

export function ArchiveCard({
  file,
  onFileChange,
  password,
  onPasswordChange,
  showPassword,
  onShowPasswordChange,
  onInspect,
}: ArchiveCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Choose your archive
        </CardTitle>
      </CardHeader>
      <CardContent className={s.formBody}>
        <label className={s.fileField}>
          <span>SigNote vault archive</span>
          <Input
            type="file"
            accept=".snvault,application/vnd.signote.vault"
            onChange={(event) => onFileChange(event.target.files?.[0] ?? null)}
            aria-describedby="import-file-help"
          />
        </label>
        <p className={s.help} id="import-file-help">
          The selected file stays on this device. Only the records and attachments that change your vault are uploaded.
        </p>
        <label className={s.passwordField}>
          <span>Archive password</span>
          <span className={s.inputWrap}>
            <Input
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(event) => onPasswordChange(event.target.value)}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className={s.reveal}
              onClick={() => onShowPasswordChange(!showPassword)}
              aria-label={showPassword ? 'Hide archive password' : 'Show archive password'}
              aria-pressed={showPassword}
            >
              {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </Button>
          </span>
        </label>
        <div className={s.actions}>
          <Link href="/profile">
            <Button variant="ghost">Back to profile</Button>
          </Link>
          <Button onClick={onInspect} disabled={!file || !password}>
            <FileArchive aria-hidden="true" /> Inspect archive
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

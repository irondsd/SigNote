import { useState } from 'react';
import { Copy, Eye, EyeOff, Sparkles } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import s from './page.module.scss';

const MIN_PASSWORD_LENGTH = 12;

/** `generated` is the password as it was generated, until the user types one of their own. */
export type ArchivePassword = { password: string; confirmation: string; generated: string | null };
export const NO_PASSWORD: ArchivePassword = { password: '', confirmation: '', generated: null };
export const isUsable = ({ password, confirmation }: ArchivePassword) =>
  password.length >= MIN_PASSWORD_LENGTH && password === confirmation;

function generatedPassword(): string {
  const random = crypto.getRandomValues(new Uint8Array(24));
  let binary = '';
  for (const value of random) binary += String.fromCharCode(value);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

type ArchivePasswordCardProps = {
  value: ArchivePassword;
  onChange: (value: ArchivePassword) => void;
  disabled: boolean;
};

export function ArchivePasswordCard({ value, onChange, disabled }: ArchivePasswordCardProps) {
  const [showPassword, setShowPassword] = useState(false);
  const { password, confirmation, generated } = value;
  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = confirmation.length > 0 && confirmation !== password;

  const generate = () => {
    const strong = generatedPassword();
    onChange({ password: strong, confirmation: strong, generated: strong });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Protect the archive
        </CardTitle>
      </CardHeader>
      <CardContent className={s.passwordBody}>
        <p className={s.help} id="archive-password-help">
          This is a new password for the backup file—not your vault passphrase. SigNote cannot recover it. You will
          still need your original vault passphrase after restoration.
        </p>
        <div className={s.passwordGrid}>
          <label>
            <span>Archive password</span>
            <div className={s.inputWrap}>
              <Input
                className={s.passwordInput}
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={password}
                onChange={(event) => onChange({ ...value, password: event.target.value, generated: null })}
                disabled={disabled}
                aria-describedby={`archive-password-help${tooShort ? ' password-error' : ''}`}
                aria-invalid={tooShort}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                className={s.reveal}
                onClick={() => setShowPassword((current) => !current)}
                aria-label={showPassword ? 'Hide archive passwords' : 'Show archive passwords'}
                aria-pressed={showPassword}
                disabled={disabled}
              >
                {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              </Button>
            </div>
          </label>
          <label>
            <span>Confirm password</span>
            <Input
              className={s.passwordInput}
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmation}
              onChange={(event) => onChange({ ...value, confirmation: event.target.value })}
              disabled={disabled}
              aria-describedby={mismatch ? 'confirmation-error' : undefined}
              aria-invalid={mismatch}
            />
          </label>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={s.generateButton}
          disabled={disabled}
          onClick={generate}
        >
          <Sparkles aria-hidden="true" /> Generate a strong password
        </Button>
        {generated && (
          <div className={s.generated}>
            <code>{generated}</code>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Copy generated password"
              onClick={() => void navigator.clipboard.writeText(generated).then(() => toast.success('Password copied'))}
            >
              <Copy aria-hidden="true" />
            </Button>
          </div>
        )}
        {tooShort && (
          <p className={s.validation} id="password-error">
            Use at least {MIN_PASSWORD_LENGTH} characters.
          </p>
        )}
        {mismatch && (
          <p className={s.validation} id="confirmation-error">
            Passwords do not match.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

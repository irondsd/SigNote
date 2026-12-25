import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OTP_ALGORITHMS, OTP_DIGITS, type OtpAlgorithm, type OtpDigits } from '@/lib/otp/totp';
import s from './NewAuthModal.module.scss';

export type ManualDraft = {
  issuer: string;
  account: string;
  secret: string;
  algorithm: OtpAlgorithm;
  digits: OtpDigits;
  period: number;
};

export const EMPTY_MANUAL_DRAFT: ManualDraft = {
  issuer: '',
  account: '',
  secret: '',
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
};

type ManualEntryFormProps = {
  draft: ManualDraft;
  busy: boolean;
  onChange: (draft: ManualDraft) => void;
  onSubmit: () => void;
};

export function ManualEntryForm({ draft, busy, onChange, onSubmit }: ManualEntryFormProps) {
  return (
    <div className={s.form}>
      <div className={s.row}>
        <div className={s.field}>
          <Label htmlFor="otp-issuer">Service</Label>
          <Input
            id="otp-issuer"
            value={draft.issuer}
            onChange={(e) => onChange({ ...draft, issuer: e.target.value })}
            placeholder="GitHub"
            autoComplete="off"
          />
        </div>
        <div className={s.field}>
          <Label htmlFor="otp-account">Account</Label>
          <Input
            id="otp-account"
            value={draft.account}
            onChange={(e) => onChange({ ...draft, account: e.target.value })}
            placeholder="you@example.com"
            autoComplete="off"
          />
        </div>
      </div>

      <Label htmlFor="otp-secret">Setup key</Label>
      <Input
        id="otp-secret"
        value={draft.secret}
        onChange={(e) => onChange({ ...draft, secret: e.target.value })}
        placeholder="JBSW Y3DP EHPK 3PXP"
        autoComplete="off"
        spellCheck={false}
        className={s.mono}
      />

      <details className={s.advanced}>
        <summary>Advanced</summary>
        <div className={s.row}>
          <div className={s.field}>
            <Label htmlFor="otp-algorithm">Algorithm</Label>
            <select
              id="otp-algorithm"
              className={s.select}
              value={draft.algorithm}
              onChange={(e) => onChange({ ...draft, algorithm: e.target.value as OtpAlgorithm })}
            >
              {OTP_ALGORITHMS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>
          <div className={s.field}>
            <Label htmlFor="otp-digits">Digits</Label>
            <select
              id="otp-digits"
              className={s.select}
              value={draft.digits}
              onChange={(e) => onChange({ ...draft, digits: Number(e.target.value) as OtpDigits })}
            >
              {OTP_DIGITS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
          <div className={s.field}>
            <Label htmlFor="otp-period">Period</Label>
            <Input
              id="otp-period"
              type="number"
              min={1}
              max={3600}
              value={draft.period}
              onChange={(e) => onChange({ ...draft, period: Number(e.target.value) })}
            />
          </div>
        </div>
      </details>

      <Button onClick={onSubmit} disabled={busy || !draft.secret.trim()}>
        Add credential
      </Button>
    </div>
  );
}

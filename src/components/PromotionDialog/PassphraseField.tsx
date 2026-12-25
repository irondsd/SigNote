import { PasswordInput } from '@/components/PasswordInput/PasswordInput';

export function PassphraseField({
  id,
  label,
  value,
  onChange,
  autoComplete,
  disabled,
  autoFocus,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password';
  disabled: boolean;
  autoFocus?: boolean;
}) {
  return (
    <div className="grid gap-1.5 text-left">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <PasswordInput
        id={id}
        autoComplete={autoComplete}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoFocus={autoFocus}
        visibilityLabel={label.toLowerCase()}
      />
    </div>
  );
}

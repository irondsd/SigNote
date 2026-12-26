import type { NoteColor, NotePattern } from '@/config/noteStyles';
import type { OtpSecrets } from '@/lib/otp/record';
import type { BiometricWrap } from '@/lib/otpBiometric';
import type { PendingMark } from '@/lib/tiers';

export type OtpPhase =
  /** Resolving the session and any local vault. Render nothing decisive yet. */
  | 'loading'
  /** No local vault and no session: there is nothing to show and nothing to enroll. */
  | 'signed-out'
  /** A session, but this device is not enrolled — show the trust prompt. */
  | 'not-enrolled'
  /** A trusted device that requires biometrics, and they have not been given
   *  yet. The key is stored only encrypted under a passkey; nothing renders. */
  | 'locked'
  /** A vault key is in hand. Codes generate, with or without a session. */
  | 'ready';

export type OtpSyncState =
  | 'idle'
  /** A request is in flight. */
  | 'syncing'
  /** Last sync succeeded. */
  | 'online'
  /** No network. Codes keep generating, and changes wait on this device. */
  | 'offline'
  /** Session termination is being handled. */
  | 'signed-out'
  | 'error';

export type AuthRecord = {
  id: string;
  revision: number;
  position: number;
  archived: boolean;
  color: NoteColor | null;
  pattern: NotePattern | null;
  updatedAt: string;
  /** Null when this record could not be decrypted with the current key. */
  secrets: OtpSecrets | null;
  /** Set while a change to it is only on this device. */
  pending?: PendingMark;
};

export type AuthStyle = {
  color?: NoteColor | null;
  pattern?: NotePattern | null;
};

export type NewAuthInput = AuthStyle & { secrets: OtpSecrets };

export type OtpMutations = {
  create: (input: NewAuthInput) => Promise<void>;
  updateSecrets: (id: string, secrets: OtpSecrets) => Promise<void>;
  setStyle: (id: string, patch: AuthStyle) => Promise<void>;
  setArchived: (id: string, archived: boolean) => Promise<void>;
  setPosition: (id: string, position: number) => Promise<void>;
  /**
   * Rewrites every position with fresh, evenly spaced values, in the order
   * given. The escape hatch for a list whose gaps have been bisected away: once
   * two neighbours share a position, no midpoint can separate them.
   */
  renumber: (ordered: AuthRecord[]) => Promise<void>;
  remove: (id: string) => Promise<void>;
};

export type OtpVaultValue = OtpMutations & {
  phase: OtpPhase;
  syncState: OtpSyncState;
  /** True when the key is persisted on this device; false in memory-only mode. */
  trusted: boolean;
  /** True when this device's key is locked behind Face ID / Touch ID /
   *  fingerprint. Implies `trusted`. */
  biometric: boolean;
  /** Which account's vault is on screen. */
  vaultUserId: string | null;
  records: AuthRecord[];
  /** Clock correction. Codes are generated from `Date.now() + this`. */
  serverTimeOffsetMs: number;
  /** True when the device clock is more than half a period out. */
  clockSuspect: boolean;
  /** Vaults belonging to *other* accounts, offered for removal on sign-in. */
  strandedUserIds: string[];
  /** False while `phase` is 'ready' but no record snapshot has arrived yet —
   *  the list is empty because nothing has been fetched, not because the vault
   *  is. Enrollment is the one path that gets there, so the page waits for the
   *  first sync instead of flashing the empty state. */
  hydrated: boolean;

  enroll: (mek: CryptoKey, options: { trust: boolean }) => Promise<void>;
  /**
   * Trusts this device with the key stored only under a passkey. Also turns
   * biometric unlock on for a device that is already trusted. `keyBits` is the
   * raw vault key `wrap` encrypts; the caller zeroes it afterwards.
   */
  enrollWithBiometrics: (keyBits: Uint8Array, wrap: BiometricWrap) => Promise<void>;
  /** Biometric prompt → key in memory. Call straight from a tap (iOS). */
  unlock: () => Promise<void>;
  /** Drops the key and every decrypted record. No-op without biometrics. */
  lock: () => void;
  forget: () => Promise<void>;
  forgetUser: (userId: string) => Promise<void>;
  sync: () => Promise<void>;
};

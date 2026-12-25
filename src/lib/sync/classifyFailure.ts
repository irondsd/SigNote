import { generationConflictOf } from '@/lib/encryptionGeneration';

export type Failure =
  /** No answer. Whether the change was applied is unknown. */
  | 'unreachable'
  /** The server cannot do it right now. It may be just this note, so others are still tried. */
  | 'broken'
  /** The server asks everyone to wait. */
  | 'busy'
  /** Not with this session or this vault generation. Something else has to happen first. */
  | 'stop'
  /** A note to be created exists already. */
  | 'exists'
  /** Never, as it is. */
  | 'refused';

type WireError = { message?: string; data?: { code?: string } | null };

const BY_CODE: Record<string, Failure> = {
  UNAUTHORIZED: 'stop',
  TOO_MANY_REQUESTS: 'busy',
  TIMEOUT: 'broken',
  CLIENT_CLOSED_REQUEST: 'broken',
  INTERNAL_SERVER_ERROR: 'broken',
  NOT_IMPLEMENTED: 'broken',
  BAD_GATEWAY: 'broken',
  SERVICE_UNAVAILABLE: 'broken',
  GATEWAY_TIMEOUT: 'broken',
};

/** What a failed attempt to send a change means for it. */
export function classifyFailure(error: unknown): Failure {
  const conflict = generationConflictOf(error);
  if (conflict) return conflict === 'ROTATION_IN_PROGRESS' ? 'busy' : 'stop';

  const { message, data } = (error ?? {}) as WireError;
  // Not our server's words: no network, a login page, a proxy, a crash.
  if (!data?.code) return 'unreachable';
  if (message === 'ACCOUNT_MISMATCH') return 'stop';
  if (data.code === 'CONFLICT') return 'exists';
  return BY_CODE[data.code] ?? 'refused';
}

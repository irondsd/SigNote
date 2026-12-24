const DEVELOPMENT_ORIGIN = 'http://localhost:5000';
const PRODUCTION_ORIGIN = 'https://signote.tech';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseOrigin(value: string): URL {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid SigNote desktop origin: ${value}`);
  }

  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('SIGNOTE_DESKTOP_ORIGIN must be an origin without credentials, a path, query, or hash');
  }

  return url;
}

export function resolveAppOrigin(isPackaged: boolean, configuredOrigin = process.env.SIGNOTE_DESKTOP_ORIGIN): URL {
  const url = parseOrigin(configuredOrigin ?? (isPackaged ? PRODUCTION_ORIGIN : DEVELOPMENT_ORIGIN));
  const isLocalDevelopmentOrigin = !isPackaged && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);

  if (url.protocol !== 'https:' && !isLocalDevelopmentOrigin) {
    throw new Error('SigNote desktop requires HTTPS except for a local development origin');
  }

  return url;
}

export function isAllowedAppNavigation(rawUrl: string, appOrigin: URL): boolean {
  try {
    const target = new URL(rawUrl);
    return target.origin === appOrigin.origin && (target.protocol === 'https:' || target.protocol === 'http:');
  } catch {
    return false;
  }
}

// Address and text only: some mail clients honour an `attach` header, which
// would let a link in a note pick a local file to send.
const MAILTO_HEADERS = new Set(['subject', 'body', 'cc', 'bcc']);

export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const target = new URL(rawUrl);
    if (target.protocol === 'mailto:') {
      return (
        target.pathname.length > 0 &&
        [...target.searchParams.keys()].every((header) => MAILTO_HEADERS.has(header.toLowerCase()))
      );
    }
    return target.protocol === 'https:' && !target.username && !target.password;
  } catch {
    return false;
  }
}

export function isAllowedBrowserLoginUrl(rawUrl: string, appOrigin: URL): boolean {
  try {
    const target = new URL(rawUrl);
    return (
      target.origin === appOrigin.origin &&
      target.pathname === '/desktop/login' &&
      !target.username &&
      !target.password &&
      !target.hash
    );
  } catch {
    return false;
  }
}

export type PermissionDetails = {
  requestingUrl?: string;
  /** Permission requests list every device kind they want. */
  mediaTypes?: readonly string[];
  /** Permission checks name one device kind at a time. */
  mediaType?: string;
  isDirectory?: boolean;
};

/**
 * Everything the renderer may do beyond an ordinary page. Each entry exists for
 * one web feature; anything not listed is denied.
 *
 * - `clipboard-sanitized-write`: every copy button. A 2FA code that is blurred
 *   until hover cannot be read any other way. Reading the clipboard stays denied.
 * - `media`: scanning an authenticator QR code. Camera only, never the microphone.
 * - `fileSystem`: vault export streams into the file chosen in the native save
 *   dialog. Electron asks this handler about every handle, even one the user has
 *   just picked, so denying it fails the export after the dialog closes. The page
 *   can only hold handles the user gave it; whole directories stay denied.
 * - `persistent-storage`: keeps Chromium from evicting the Authenticator's
 *   offline vault.
 */
function isPermittedCapability(permission: string, details: PermissionDetails): boolean {
  switch (permission) {
    case 'clipboard-sanitized-write':
    case 'persistent-storage':
      return true;
    case 'media': {
      const kinds = details.mediaTypes ?? [details.mediaType];
      return kinds.length > 0 && kinds.every((kind) => kind === 'video');
    }
    case 'fileSystem':
      return details.isDirectory !== true;
    default:
      return false;
  }
}

export function isAllowedPermission(
  permission: string,
  requestingOrigin: string,
  appOrigin: URL,
  details: PermissionDetails = {},
): boolean {
  if (!isPermittedCapability(permission, details)) return false;

  try {
    return new URL(requestingOrigin).origin === appOrigin.origin;
  } catch {
    return false;
  }
}

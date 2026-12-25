import { withPostHogConfig } from '@posthog/nextjs-config';
import withSerwistInit from '@serwist/next';
import type { NextConfig } from 'next';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { ChunkGroup, Compilation } from 'webpack';

import { APP_SHELL_PARAM } from './src/config/constants';

const isProduction = process.env.NODE_ENV === 'production';
const posthogProjectId = process.env.POSTHOG_PROJECT_ID;
const posthogApiKey = process.env.POSTHOG_API_KEY;

// Serwist would otherwise download every wallet SDK on install. Walk the
// async imports too, keeping shared chunks needed by any other route offline.
function walletOnlyFiles(compilation: Compilation) {
  const wallet = compilation.namedChunkGroups.get('wallet');
  const files = new Set<string>();
  if (!wallet) return files;

  const walletGroups = new Set([wallet]);
  for (const group of walletGroups) {
    for (const child of group.getChildren()) walletGroups.add(child);
    for (const file of group.getFiles()) files.add(file);
  }
  const appGroups = new Set<ChunkGroup>(compilation.entrypoints.values());
  for (const group of appGroups) {
    for (const child of group.getChildren()) if (child !== wallet) appGroups.add(child);
    for (const file of group.getFiles()) files.delete(file);
  }
  return files;
}

/**
 * Every page of the app, stored when the service worker installs so that it opens
 * offline without having been visited before. They are all static and hold no
 * account data. `sw.ts` looks them up by path when the network fails.
 */
function appShells() {
  // One revision for all of them, new in each build: every page names that build's chunks.
  const revision = randomUUID();
  return readdirSync('src/app/(main)', { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'page.tsx')
    .map((file) => {
      const segments = file.split(path.sep).slice(0, -1);
      const route = segments.filter((segment) => !segment.startsWith('(')).join('/');
      return { url: `/${route}?${APP_SHELL_PARAM}`, revision, size: 0 };
    });
}

const withSerwist = withSerwistInit({
  swSrc: 'src/sw.ts',
  swDest: 'public/sw.js',
  manifestTransforms: [
    (entries, compilation) => {
      const excluded = walletOnlyFiles(compilation as Compilation);
      const assets = entries.filter(({ url }) => !excluded.has(url.replace(/^\/_next\//, '')));
      return { manifest: [...assets, ...appShells()] };
    },
  ],
  disable: !isProduction,
  // On by default: reload the page whenever the connection returns. That would
  // lock an open vault and drop whatever is being typed. The app catches up by
  // itself (`lib/connectivity.ts`).
  reloadOnOnline: false,
});

/**
 * The object store the browser talks to directly.
 *
 * Key rotation transfers encrypted file bodies to presigned URLs from the page
 * itself, bypassing the app server's request-size limit. `connect-src https:`
 * already covers a real bucket, but a configured S3-compatible endpoint — R2,
 * MinIO, or the loopback mock the E2E suite runs — is a specific origin the
 * policy has to name, or every signed transfer is blocked before it is sent.
 *
 * Only the origin is added: the path, the signature and the bucket are not the
 * CSP's business, and naming a whole host is the narrowest thing this directive
 * can express.
 *
 * `headers()` is evaluated by `next build` and baked into the routes manifest,
 * so this resolves at BUILD time. `AWS_S3_ENDPOINT` configured as a runtime-only
 * variable would ship a policy with no bucket origin, and every signed transfer
 * would then be blocked by the browser with nothing to see server-side. A
 * production build therefore says out loud what it resolved, and refuses to
 * proceed on an endpoint it cannot parse.
 */
const storageOrigin = (() => {
  const endpoint = process.env.AWS_S3_ENDPOINT;
  if (!endpoint) {
    if (isProduction)
      console.warn(
        '[csp] AWS_S3_ENDPOINT is not set in the BUILD environment. connect-src will not name a storage origin; ' +
          'key rotation and direct file transfers will be blocked unless the bucket is reachable over plain https:. ' +
          'If the endpoint is configured for runtime only, expose it to the build as well.',
      );
    return null;
  }
  let origin: string;
  try {
    origin = new URL(endpoint).origin;
  } catch {
    // A malformed endpoint is a deployment error, not a reason to widen the
    // policy — and silently dropping it produces a failure with no server-side
    // symptom at all. Fail the build instead.
    throw new Error(`AWS_S3_ENDPOINT is not a valid URL: ${JSON.stringify(endpoint)}`);
  }
  if (isProduction) console.info(`[csp] connect-src storage origin: ${origin}`);
  return origin;
})();

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  // 'wasm-unsafe-eval' permits compiling WebAssembly only — not JS eval. The vault
  // backup workers need it for libsodium's Argon2id and secretstream.
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isProduction ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' https: wss:${storageOrigin ? ` ${storageOrigin}` : ''}`,
  "form-action 'self'",
  'upgrade-insecure-requests',
].join('; ');

const nextConfig: NextConfig = {
  turbopack: {},
  skipTrailingSlashRedirect: true,
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.npm_package_version,
  },
  async rewrites() {
    return [
      {
        source: '/ingest/static/:path*',
        destination: 'https://us-assets.i.posthog.com/static/:path*',
      },
      {
        source: '/ingest/array/:path*',
        destination: 'https://us-assets.i.posthog.com/array/:path*',
      },
      {
        source: '/ingest/:path*',
        destination: 'https://us.i.posthog.com/:path*',
      },
    ];
  },
  async headers() {
    const securityHeaders = [
      { key: 'Content-Security-Policy', value: contentSecurityPolicy },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      // `camera=(self)`, not `camera=()`: the authenticator scans QR codes with
      // getUserMedia, and a bare `camera=()` disables it for our own origin.
      // Frames are decoded in the page and never uploaded.
      { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()' },
    ];

    if (isProduction) {
      securityHeaders.push({
        key: 'Strict-Transport-Security',
        value: 'max-age=63072000; includeSubDomains; preload',
      });
    }

    return [
      {
        source: '/(.*)',
        headers: securityHeaders,
      },
    ];
  },
};

const configWithSerwist = withSerwist(nextConfig);

// Sourcemap uploads are opt-in so local and E2E builds do not need PostHog's
// private build-time credentials. Vercel enables them by setting the project ID.
export default posthogProjectId && posthogApiKey
  ? withPostHogConfig(configWithSerwist, {
      personalApiKey: posthogApiKey,
      projectId: posthogProjectId,
      host: process.env.POSTHOG_HOST,
      sourcemaps: {
        enabled: true,
        deleteAfterUpload: true,
      },
    })
  : configWithSerwist;

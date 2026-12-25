import { after } from 'next/server';
import CredentialsProvider from 'next-auth/providers/credentials';
import GoogleProvider from 'next-auth/providers/google';
import type { NextAuthOptions } from 'next-auth';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { v7 as uuidv7 } from 'uuid';

import { revokeSessionBySid } from '@/controllers/authSessions';
import { getDisplayName, upsertEmailUser, upsertSiweUser, upsertGoogleUser } from '@/controllers/users';
import { consumeSignInCode } from '@/controllers/emailSignInCodes';
import { consumeChallenge } from '@/controllers/passkeyChallenges';
import { createPasskeyUser, findPasskeyByCredentialId, recordPasskeyUse } from '@/controllers/passkeys';
import { sendWelcomeEmail } from '@/server/mail/notificationEmails';
import { readWebAuthnChallenge, verifyPasskeyAuthentication, verifyPasskeyRegistration } from '@/server/auth/passkeys';
import { validateSiweCredentials } from '@/server/auth/siwe';
import { resolveSignInClient } from '@/server/auth/authClient';
import { AUTH_SESSION_MAX_AGE_SECONDS, AUTH_SESSION_UPDATE_AGE_SECONDS } from '@/config/authConstants';
import { captureSessionEpoch } from '@/controllers/authSessions';
import { VaultConflictError } from '@/db/encryptionState';

export const authOptions: NextAuthOptions = {
  secret: process.env.NEXTAUTH_SECRET,
  // Our own page instead of NextAuth's built-in ones; copy lives in lib/authErrors.ts.
  // Both keys, because NextAuth v4 splits errors between them: `Callback`,
  // `OAuthCallback`, `OAuthSignin`, `OAuthAccountNotLinked` and the like are
  // bounced from its error route to the *sign-in* page (`?error=`), and only the
  // rest reach `pages.error`. Every `signIn()` here names a provider, so the
  // sign-in page is never shown for anything but a failure.
  pages: { signIn: '/auth/error', error: '/auth/error' },
  session: {
    strategy: 'jwt',
    maxAge: AUTH_SESSION_MAX_AGE_SECONDS,
    updateAge: AUTH_SESSION_UPDATE_AGE_SECONDS,
  },
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      authorization: {
        params: {
          prompt: 'select_account',
        },
      },
      // In tests, GOOGLE_OAUTH_WELL_KNOWN points to a local mock OIDC server so
      // NextAuth discovers all endpoints from there instead of real Google.
      // Omitting the spread (undefined value) preserves the built-in default.
      ...(process.env.GOOGLE_OAUTH_WELL_KNOWN ? { wellKnown: process.env.GOOGLE_OAUTH_WELL_KNOWN } : {}),
    }),
    CredentialsProvider({
      name: 'Ethereum',
      credentials: {
        message: {
          label: 'Message',
          type: 'text',
        },
        signature: {
          label: 'Signature',
          type: 'text',
        },
        client: {
          label: 'Client',
          type: 'text',
        },
      },
      async authorize(credentials) {
        if (!credentials?.message || !credentials?.signature) return null;

        const valid = await validateSiweCredentials(credentials.message, credentials.signature);
        if (!valid) return null;

        const result = await upsertSiweUser(valid.address);
        if (!result) return null;

        // A wallet-only account has no address, so this is a no-op today. It
        // stays wired so a later-linked identity isn't the only way in.
        if (result.created) after(() => sendWelcomeEmail(result.user._id));

        // This value labels the session in the device list only. It is never
        // used as an authorization or trust boundary.
        const client = credentials.client === 'desktop' ? 'desktop' : 'web';
        return { id: result.user._id.toString(), name: result.user.displayName, client };
      },
    }),
    CredentialsProvider({
      // An explicit id, unlike the SIWE provider above: `account.provider` is
      // how the jwt callback tells the two credentials flows apart.
      id: 'email-otp',
      name: 'Email',
      credentials: {
        email: { label: 'Email', type: 'email' },
        code: { label: 'Code', type: 'text' },
        client: { label: 'Client', type: 'text' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.code) return null;

        // Burning the code is the whole authentication. Every failure returns
        // the same null — which of them it was is only useful to a guesser.
        const outcome = await consumeSignInCode({ email: credentials.email, code: credentials.code });
        if (outcome !== 'ok') return null;

        const result = await upsertEmailUser(credentials.email);
        if (!result) return null;

        if (result.created) after(() => sendWelcomeEmail(result.user._id));

        const client = credentials.client === 'desktop' ? 'desktop' : 'web';
        return { id: result.user._id.toString(), name: result.user.displayName, client };
      },
    }),
    CredentialsProvider({
      id: 'passkey',
      name: 'Passkey',
      credentials: {
        assertion: { label: 'Assertion', type: 'text' },
        registration: { label: 'Registration', type: 'text' },
        nickname: { label: 'Nickname', type: 'text' },
        client: { label: 'Client', type: 'text' },
      },
      async authorize(credentials) {
        try {
          if (credentials?.assertion) {
            const response = JSON.parse(credentials.assertion) as AuthenticationResponseJSON;
            const challenge = readWebAuthnChallenge(response);
            if (!challenge) return null;

            const challengeRow = await consumeChallenge({ challenge, kind: 'authenticate', userId: null });
            if (!challengeRow) return null;

            const passkey = await findPasskeyByCredentialId(response.id);
            if (!passkey) return null;
            const verified = await verifyPasskeyAuthentication(response, challengeRow.challenge, passkey);
            if (!verified) return null;

            await recordPasskeyUse(passkey.id, verified.newCounter);
            const displayName = await getDisplayName(passkey.userId);
            if (!displayName) return null;
            return { id: passkey.userId, name: displayName, client: 'web' };
          }

          if (credentials?.registration) {
            const response = JSON.parse(credentials.registration) as RegistrationResponseJSON;
            const challenge = readWebAuthnChallenge(response);
            if (!challenge) return null;

            // Sign-up has its own challenge pool. A protected registration can
            // never be burned or redeemed through this signed-out flow.
            const challengeRow = await consumeChallenge({ challenge, kind: 'signup' });
            if (!challengeRow?.userId) return null;
            const verified = await verifyPasskeyRegistration(response, challengeRow.challenge);
            if (!verified) return null;

            const nickname =
              credentials.nickname?.trim().slice(0, 50) || (verified.backedUp ? 'Synced passkey' : 'Passkey');
            const result = await createPasskeyUser({
              userId: challengeRow.userId,
              ...verified,
              nickname,
            });
            if (!result) return null;

            after(() => sendWelcomeEmail(result.user.id));
            return { id: result.user.id, name: result.user.displayName, client: 'web' };
          }
        } catch {
          // Authentication failures deliberately collapse to one result. The
          // client must not learn whether a credential, challenge, or counter
          // was the part that failed.
          return null;
        }

        return null;
      },
    }),
  ],
  callbacks: {
    async signIn({ account, profile }) {
      if (account?.provider === 'google' && profile?.sub) {
        const displayName = profile.name ?? profile.email ?? profile.sub;
        const picture = (profile as { picture?: string }).picture;
        // Only a `true` here lets the address attach to the account. Google
        // sets it on every real account, so the false branch should never fire
        // — but an unverified claim is not proof of anything, and the whole
        // one-address-one-account rule rests on this flag.
        const emailVerified = (profile as { email_verified?: boolean }).email_verified === true;
        let result: Awaited<ReturnType<typeof upsertGoogleUser>>;
        try {
          result = await upsertGoogleUser(profile.sub, displayName, profile.email, picture, emailVerified);
        } catch (error) {
          // NextAuth v4 puts a thrown signIn callback's message in ?error=.
          // Drizzle errors contain a newline, which makes the subsequent
          // Location header invalid and hides the original database failure.
          console.error('[auth] Google sign-in failed:', error);
          const code = error instanceof VaultConflictError ? error.code : 'Callback';
          return `/auth/error?error=${code}`;
        }
        if (!result) return false;
        if ('error' in result) {
          // A string return is a redirect. The address belongs to someone, and
          // Google didn't vouch for it, so there is nothing safe to do here.
          return '/auth/error?error=EmailTaken';
        }

        if (result.created) after(() => sendWelcomeEmail(result.user._id));

        // Store the user id and displayName on the account so jwt callback can use them
        account.userId = result.user._id.toString();
        account.displayName = result.user.displayName;
      }
      return true;
    },
    async jwt({ token, account, user }) {
      if (account) {
        // First sign-in for this JWT — issue a session id and capture the provider.
        // Subsequent calls (token refresh) have no `account` and pass the existing claims through unchanged.
        if (account.provider === 'google' && account.userId) {
          token.sub = account.userId;
          token.name = account.displayName ?? token.name;
        }
        // Credentials and passkey providers put the account id on `user`.
        // Stamp it explicitly so the epoch capture and the later audit-row
        // validation always bind to the same account identity.
        if (!(account.provider === 'google' && account.userId) && typeof user?.id === 'string') {
          token.sub = user.id;
        }
        // NextAuth's CredentialsProvider has no explicit `id`, so account.provider
        // is the literal 'credentials' — map it to our internal 'siwe' label.
        if (account.provider === 'google') {
          token.provider = 'google';
        } else if (account.provider === 'email-otp') {
          token.provider = 'email';
        } else if (account.provider === 'passkey') {
          token.provider = 'passkey';
        } else if (account.provider === 'credentials') {
          token.provider = 'siwe';
        }
        token.client = resolveSignInClient(account.provider, user?.client);

        // The sid and epoch are immutable claims for this sign-in. Refreshes
        // enter the callback without `account` and therefore never upgrade a
        // token to a newer account epoch.
        if (!token.sid && typeof token.sub === 'string') {
          token.sid = uuidv7();
          token.sessionEpoch = await captureSessionEpoch(token.sub, token.sid);
        }
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user && typeof token.sub === 'string') {
        session.user.id = token.sub;
      }
      session.authProvider = token.provider;

      return session;
    },
  },
  events: {
    async signOut({ token }) {
      if (token?.sid) {
        await revokeSessionBySid(token.sid);
      }
    },
  },
};

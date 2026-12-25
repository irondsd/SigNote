import { getRedirectUri } from './utils';

type GoogleCredentials = { code: string; clientId: string; clientSecret: string };

type GoogleUser = {
  id: string;
  email?: string;
  emailVerified?: boolean;
  rawProfileJson: { displayName?: string; image?: string };
};

/** Trades the authorization code for the Google account behind it, or null if Google refuses. */
export async function fetchGoogleUser({ code, clientId, clientSecret }: GoogleCredentials): Promise<GoogleUser | null> {
  const tokenUrl = process.env.GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token';
  const tokenRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: getRedirectUri(),
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) return null;

  const tokens = (await tokenRes.json()) as { access_token?: string };
  if (!tokens.access_token) return null;

  const userInfoUrl = process.env.GOOGLE_USERINFO_URL ?? 'https://www.googleapis.com/oauth2/v2/userinfo';
  const userInfoRes = await fetch(userInfoUrl, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
  if (!userInfoRes.ok) return null;

  // The two userinfo versions name the same facts differently.
  const userInfo = (await userInfoRes.json()) as {
    id?: string;
    sub?: string;
    email?: string;
    verified_email?: boolean;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  const id = userInfo.id ?? userInfo.sub;
  if (!id) return null;

  return {
    id,
    email: userInfo.email,
    emailVerified: userInfo.verified_email ?? userInfo.email_verified,
    rawProfileJson: { displayName: userInfo.name, image: userInfo.picture },
  };
}

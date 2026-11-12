import { createHash } from 'node:crypto';
import { randomToken } from '../lib/crypto.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export const googleEnabled = (cfg) => !!(cfg.google.clientId && cfg.google.clientSecret);

/** Where Google sends the member back to. Always on the PUBLIC_URL host, so the state cookie set there is the one returned. */
export const googleRedirectUri = (cfg) => `${cfg.publicUrl.replace(/\/$/, '')}/api/auth/google/callback`;

/** Authorization code flow with PKCE. Returns the URL to send the browser to, plus the secrets to remember for the callback. */
export function startGoogle(cfg) {
  const state = randomToken(16);
  const verifier = randomToken(32); // 43 URL-safe characters
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: cfg.google.clientId,
    redirect_uri: googleRedirectUri(cfg),
    response_type: 'code',
    scope: 'openid email',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return { url: url.toString(), state, verifier };
}

/**
 * Trades the code for the member's identity. The ID token comes straight from Google's token endpoint over TLS,
 * so (OpenID Connect Core 3.1.3.7) it is trusted without checking its signature; issuer, audience and expiry are
 * still checked. Returns { sub, email } and refuses an email Google has not verified.
 */
export async function finishGoogle(ctx, { code, verifier }) {
  const { cfg } = ctx;
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const res = await doFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      code_verifier: verifier,
      client_id: cfg.google.clientId,
      client_secret: cfg.google.clientSecret,
      redirect_uri: googleRedirectUri(cfg),
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status})`);
  const { id_token: idToken } = await res.json();
  const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1] ?? '', 'base64url').toString('utf8'));
  if (!ISSUERS.includes(claims.iss)) throw new Error('Google token has the wrong issuer');
  if (claims.aud !== cfg.google.clientId) throw new Error('Google token is for a different app');
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new Error('Google token has expired');
  if (!claims.sub || !claims.email) throw new Error('Google token has no email');
  if (claims.email_verified !== true && claims.email_verified !== 'true') throw new Error('Google has not verified this email');
  return { sub: String(claims.sub).slice(0, 64), email: String(claims.email) };
}

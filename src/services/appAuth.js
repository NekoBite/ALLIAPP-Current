import { createHash, timingSafeEqual } from 'node:crypto';
import { randomToken, sha256 } from '../lib/crypto.js';
import { withTx } from '../db.js';

/** How long the one-time code in alli://auth?c=… stays valid. */
const CODE_MINUTES = 2;
/** PKCE (RFC 7636): a verifier is 43–128 characters of [A-Za-z0-9-._~]; its S256 challenge is 43 base64url characters. */
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

const refuse = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** After a Google sign-in from the native app: a one-time code the app swaps for a session token. */
export async function issueAppCode(db, userId, challenge) {
  if (!CHALLENGE_RE.test(String(challenge ?? ''))) throw refuse('Bad sign-in request');
  const code = randomToken(32);
  await db.query(
    'INSERT INTO app_sign_in_codes (code_hash, user_id, challenge, expires_at) VALUES (?, ?, ?, UTC_TIMESTAMP() + INTERVAL ? MINUTE)',
    [sha256(code), userId, challenge, CODE_MINUTES],
  );
  return code;
}

/**
 * Swaps a one-time code for a new session token. The code is deleted on the first try, right or wrong, so it can be
 * guessed at most once; the verifier must hash to the challenge the app sent when it started. Returns { token, user }.
 */
export async function exchangeAppCode(ctx, { code, verifier }) {
  const { db, cfg } = ctx;
  if (typeof code !== 'string' || !code || code.length > 100) throw refuse('Sign-in link expired. Please try again.');
  // A refusal is returned from the transaction, not thrown in it: a throw would roll back the delete, and a code that
  // survived a wrong verifier could be tried again.
  const out = await withTx(db, async (conn) => {
    const [[row]] = await conn.query(
      'SELECT user_id, challenge, expires_at > UTC_TIMESTAMP() AS live FROM app_sign_in_codes WHERE code_hash = ? FOR UPDATE',
      [sha256(code)],
    );
    if (!row) return { error: refuse('Sign-in link expired. Please try again.') };
    await conn.query('DELETE FROM app_sign_in_codes WHERE code_hash = ?', [sha256(code)]);
    if (!row.live) return { error: refuse('Sign-in link expired. Please try again.') };
    const v = String(verifier ?? '');
    const expected = Buffer.from(row.challenge);
    const got = Buffer.from(VERIFIER_RE.test(v) ? createHash('sha256').update(v).digest('base64url') : '');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      return { error: refuse('Sign-in did not match this app. Please try again.') };
    }

    const [[user]] = await conn.query('SELECT * FROM users WHERE id = ?', [row.user_id]);
    if (!user || user.suspended_at) {
      return { error: Object.assign(new Error('This account is suspended. Contact support.'), { statusCode: 403 }) };
    }
    const token = randomToken();
    await conn.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY)',
      [sha256(token), user.id, cfg.sessionDays],
    );
    return { token, user };
  });
  if (out.error) throw out.error;
  return out;
}

import { hmac, sha256, randomToken, sixDigitCode, safeEqualHex } from '../lib/crypto.js';
import { withTx } from '../db.js';
import { createUser, findUserByEmail, findUserByUsername, normaliseEmail } from './users.js';
import { ValidationError, currentSettings } from './settings.js';

class TooManyRequests extends Error {
  constructor(m) { super(m); this.statusCode = 429; }
}

const MAX_ATTEMPTS = 5;

export async function requestLoginCode(ctx, rawEmail) {
  const { db, cfg, mailer } = ctx;
  const email = normaliseEmail(rawEmail);
  if (!email) throw new ValidationError('Enter a valid email address');

  const [[{ n }]] = await db.query(
    'SELECT COUNT(*) AS n FROM login_codes WHERE email = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR',
    [email],
  );
  if (n >= cfg.loginCodesPerHour) throw new TooManyRequests('Too many codes requested. Try again later.');

  const code = sixDigitCode();
  await db.query(
    'INSERT INTO login_codes (email, code_hash, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? MINUTE)',
    [email, hmac(cfg.appSecret, `${email}:${code}`), cfg.loginCodeMinutes],
  );
  await mailer.send({
    to: email,
    subject: `Your ALLI Run code: ${code}`,
    text: `Your ALLI Run sign-in code is ${code}\n\nIt expires in ${cfg.loginCodeMinutes} minutes. If you did not request it, ignore this email.`,
  });
}

/**
 * Checks the code; creates the account on first login (with the referrer as sponsor).
 * Returns { token, user, created }.
 */
export async function verifyLoginCode(ctx, { email: rawEmail, code, ref }) {
  const { db, cfg } = ctx;
  const email = normaliseEmail(rawEmail);
  if (!email || !/^\d{6}$/.test(String(code ?? ''))) throw new ValidationError('Invalid email or code');

  return withTx(db, async (conn) => {
    const [rows] = await conn.query(
      `SELECT id, code_hash, attempts FROM login_codes
        WHERE email = ? AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP()
        ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [email],
    );
    const row = rows[0];
    if (!row || row.attempts >= MAX_ATTEMPTS) throw new ValidationError('Code expired. Request a new one.');
    if (!safeEqualHex(row.code_hash, hmac(cfg.appSecret, `${email}:${code}`))) {
      await conn.query('UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]);
      // Commit the attempt counter even though the login fails.
      return { failed: true };
    }
    let user = await findUserByEmail(conn, email);
    let created = false;
    if (user?.suspended_at) return { suspended: true };
    const sponsor = !user && ref ? await findUserByUsername(conn, String(ref)) : null;
    // Checked before the code is used up, so the person can open their invite link and retry.
    if (!user && !sponsor && (await currentSettings(conn)).config.referralRequired) return { needsReferral: true };
    await conn.query('UPDATE login_codes SET consumed_at = UTC_TIMESTAMP() WHERE id = ?', [row.id]);

    if (!user) {
      const id = await createUser(conn, { email, sponsorId: sponsor?.id ?? null, xpub: cfg.depositXpub });
      [[user]] = await conn.query('SELECT * FROM users WHERE id = ?', [id]);
      created = true;
    }

    const token = randomToken();
    await conn.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY)',
      [sha256(token), user.id, cfg.sessionDays],
    );
    return { token, user, created };
  }).then((r) => {
    if (r.failed) throw new ValidationError('Incorrect code');
    if (r.suspended) throw Object.assign(new Error('This account is suspended. Contact support.'), { statusCode: 403 });
    if (r.needsReferral) throw new ValidationError('Sign-up is by invitation only. Open the invite link you were given and try again.');
    return r;
  });
}

export async function sessionUser(db, token) {
  if (!token) return null;
  const [rows] = await db.query(
    `SELECT u.*, s.created_at AS session_created_at, s.mfa_verified_at AS session_mfa_at, s.token_hash AS session_hash
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP() AND u.suspended_at IS NULL`,
    [sha256(token)],
  );
  return rows[0] || null;
}

export async function endSession(db, token) {
  if (token) await db.query('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
}

/** Marks the current session as having passed a 2FA check (required for the back office). */
export async function markSessionMfa(db, sessionHash) {
  await db.query('UPDATE sessions SET mfa_verified_at = UTC_TIMESTAMP() WHERE token_hash = ?', [sessionHash]);
}

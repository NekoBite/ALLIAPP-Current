import { hmac, sha256, randomToken, sixDigitCode, safeEqualHex } from '../lib/crypto.js';
import { withTx } from '../db.js';
import { createUser, findUserByEmail, findUserByUsername, normaliseEmail } from './users.js';
import { ValidationError, currentSettings } from './settings.js';
import { hashPassword, passwordProblem, verifyAgainstNothing, verifyPassword } from '../lib/password.js';
import { STAFF_ROLES } from './staff.js';

class TooManyRequests extends Error {
  constructor(m) { super(m); this.statusCode = 429; }
}

const MAX_ATTEMPTS = 5;
// Consecutive wrong passwords before the account pauses, and for how long. The emailed code still works.
const PASSWORD_MAX_FAILURES = 10;
const PASSWORD_LOCK_MINUTES = 15;
// How recent an emailed code must be to change a password that already exists.
const RESET_WINDOW_MINUTES = 15;

class AuthFailed extends Error {
  constructor(m = 'Incorrect email or password') { super(m); this.statusCode = 401; }
}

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
      'INSERT INTO sessions (token_hash, user_id, expires_at, otp_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY, UTC_TIMESTAMP())',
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

/** Staff sign in with the emailed code only: no password is asked for, stored or accepted. */
export const usesPassword = (user) => !STAFF_ROLES.includes(user.role);

/** Signs a member in with email and password. Returns { token, user }. */
export async function passwordLogin(ctx, { email: rawEmail, password }) {
  const { db, cfg } = ctx;
  const email = normaliseEmail(rawEmail);
  if (!email) throw new AuthFailed();
  const user = await findUserByEmail(db, email);
  // Accounts made before passwords existed have none. Sending them a code proves the mailbox before they
  // choose one, so a password can never be set by someone who only knows the email address. Nothing is
  // signed in here; the client asks for the code, then for a password.
  if (user && usesPassword(user) && !user.password_hash) {
    await requestLoginCode(ctx, email);
    return { needsPassword: true };
  }
  // The same refusal for an unknown email, staff and a wrong password.
  if (!user || !usesPassword(user) || typeof password !== 'string' || !password || password.length > 128) {
    await verifyAgainstNothing(String(password ?? ''));
    throw new AuthFailed();
  }
  if (user.pw_locked_until && new Date(user.pw_locked_until) > new Date()) {
    throw Object.assign(new Error('Too many incorrect passwords. Wait a few minutes, or use "Forgot password".'), { statusCode: 429 });
  }
  if (!(await verifyPassword(password, user.password_hash))) {
    await db.query(
      `UPDATE users SET
         pw_locked_until = IF(pw_failed_count + 1 >= ?, UTC_TIMESTAMP() + INTERVAL ? MINUTE, pw_locked_until),
         pw_failed_count = IF(pw_failed_count + 1 >= ?, 0, pw_failed_count + 1)
       WHERE id = ?`,
      [PASSWORD_MAX_FAILURES, PASSWORD_LOCK_MINUTES, PASSWORD_MAX_FAILURES, user.id],
    );
    throw new AuthFailed();
  }
  if (user.suspended_at) throw Object.assign(new Error('This account is suspended. Contact support.'), { statusCode: 403 });

  await db.query('UPDATE users SET pw_failed_count = 0, pw_locked_until = NULL WHERE id = ?', [user.id]);
  const token = randomToken();
  await db.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY)',
    [sha256(token), user.id, cfg.sessionDays],
  );
  return { token, user };
}

/**
 * Sets or replaces a member's password.
 *  - First password: any session will do. A member with no password can only have signed in by emailed code.
 *  - Changing one: the session must come from an emailed code in the last few minutes ("forgot password"),
 *    so a stolen cookie cannot lock the owner out. Every other session is signed out.
 */
export async function setPassword(ctx, user, sessionToken, password) {
  const { db } = ctx;
  if (!usesPassword(user)) throw Object.assign(new Error('Staff sign in with an emailed code.'), { statusCode: 403 });
  const problem = passwordProblem(password, user.email);
  if (problem) throw new ValidationError(problem);

  if (user.password_hash) {
    const otpAt = user.session_otp_at ? new Date(user.session_otp_at) : null;
    if (!otpAt || Date.now() - otpAt.getTime() > RESET_WINDOW_MINUTES * 60_000) {
      throw Object.assign(new Error('To change your password, sign out and request a new code first.'), { statusCode: 403 });
    }
  }
  const hash = await hashPassword(password);
  await db.query('UPDATE users SET password_hash = ?, pw_failed_count = 0, pw_locked_until = NULL WHERE id = ?', [hash, user.id]);
  await db.query('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [user.id, sha256(sessionToken ?? '')]);
}

export async function sessionUser(db, token) {
  if (!token) return null;
  const [rows] = await db.query(
    `SELECT u.*, s.created_at AS session_created_at, s.otp_at AS session_otp_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP() AND u.suspended_at IS NULL`,
    [sha256(token)],
  );
  return rows[0] || null;
}

export async function endSession(db, token) {
  if (token) await db.query('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
}

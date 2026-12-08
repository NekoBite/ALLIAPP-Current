import { codeEmail } from '../lib/emails.js';
import { hmac, sha256, randomToken, sixDigitCode, safeEqualHex } from '../lib/crypto.js';
import { withTx } from '../db.js';
import { createUser, findUserByEmail, normaliseEmail } from './users.js';
import { sponsorForSignup } from './sponsor.js';
import { grantSignupRunCycles } from './runcycles.js';
import { ValidationError } from './settings.js';
import { hashPassword, passwordProblem, PASSWORD_MAX, verifyAgainstNothing, verifyPassword } from '../lib/password.js';
import { STAFF_ROLES } from './staff.js';
import { legacyNoticeAtSignup } from './legacy.js';

class TooManyRequests extends Error {
  constructor(m, retryAfter) { super(m); this.statusCode = 429; this.retryAfter = retryAfter; }
}

const MAX_ATTEMPTS = 5;
// Password guesses: this many wrong ones in a row lock password sign-in on the account for this long. The emailed code
// still works, so the owner is never shut out.
const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_LOCK_MINUTES = 15;
// How recent an emailed code must be to change a password that already exists.
const RESET_WINDOW_MINUTES = 15;

class AuthFailed extends Error {
  /** `extra` rides along on the error so a caller (the app) can say how long the lock lasts. */
  constructor(m = 'Incorrect password. Try again.', extra = {}) {
    super(m);
    this.statusCode = 401;
    Object.assign(this, extra);
  }
}

export async function requestLoginCode(ctx, rawEmail) {
  const { db, cfg, mailer } = ctx;
  const email = normaliseEmail(rawEmail);
  if (!email) throw new ValidationError('Enter a valid email address');

  // "Resend in 0:42": while the last code is still waiting to be used, a new one has to wait, so the button cannot be
  // used to flood a mailbox. A code that was already used does not hold anything up.
  const [[{ age }]] = await db.query(
    'SELECT TIMESTAMPDIFF(SECOND, MAX(created_at), UTC_TIMESTAMP()) AS age FROM login_codes WHERE email = ? AND consumed_at IS NULL',
    [email],
  );
  if (age !== null && age < cfg.resendSeconds) {
    const wait = cfg.resendSeconds - age;
    throw new TooManyRequests(`Please wait ${wait} seconds before asking for another code.`, wait);
  }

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
  await mailer.send({ to: email, ...codeEmail({ publicUrl: cfg.publicUrl, code, minutes: cfg.loginCodeMinutes }) });
  return { resendIn: cfg.resendSeconds, expiresMinutes: cfg.loginCodeMinutes };
}

/**
 * First step of sign-in: one email field. A member who has a password goes to the password screen; everyone
 * else (new, no password yet, staff) is emailed a code. Returns { method: 'password' } or { method: 'code', resendIn }.
 */
export async function startSignIn(ctx, rawEmail) {
  const email = normaliseEmail(rawEmail);
  if (!email) throw new ValidationError('Enter a valid email address');
  const user = await findUserByEmail(ctx.db, email);
  if (user?.password_hash) return { method: 'password' };
  const { resendIn, expiresMinutes } = await requestLoginCode(ctx, email);
  return { method: 'code', resendIn, expiresMinutes };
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
    // No invite link: the default sponsor. Checked before the code is used up, so with invite-only sign-up on the
    // person can open their invite link and retry.
    const placement = user ? null : await sponsorForSignup(conn, ref);
    if (placement?.needsReferral) return { needsReferral: true };
    await conn.query('UPDATE login_codes SET consumed_at = UTC_TIMESTAMP() WHERE id = ?', [row.id]);

    if (!user) {
      const id = await createUser(conn, { email, sponsorId: placement.sponsor?.id ?? null, sponsorSource: placement.source, xpub: cfg.depositXpub });
      await grantSignupRunCycles(conn, id); // free sign-up run cycle, in the same transaction as the account
      [[user]] = await conn.query('SELECT * FROM users WHERE id = ?', [id]);
      await legacyNoticeAtSignup(conn, user); // the old-account step by notice, when it is not shown at sign-up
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

/**
 * Signs a member in with a Google account whose email Google has verified. Creates the account on first sign-in
 * (with the referrer as sponsor, same as the emailed code) and links the Google id to it. Staff are refused:
 * they sign in with the emailed code only. Throws an error with .reason = 'staff' | 'suspended' | 'invite' | 'linked'.
 * With `session: false` (the native app, which gets its session at the one-time-code exchange) no session is made and
 * `token` is null.
 */
export async function googleSignIn(ctx, { sub, email }, ref, { session = true } = {}) {
  const { db, cfg } = ctx;
  const refuse = (reason) => Object.assign(new Error(reason), { reason });
  return withTx(db, async (conn) => {
    let [[user]] = await conn.query('SELECT * FROM users WHERE google_sub = ? FOR UPDATE', [sub]);
    if (!user) {
      user = await findUserByEmail(conn, normaliseEmail(email));
      if (user?.google_sub && user.google_sub !== sub) throw refuse('linked');
    }
    let created = false;
    if (user) {
      if (STAFF_ROLES.includes(user.role)) throw refuse('staff'); // staff sign in with a password or an emailed code, never Google
      if (user.suspended_at) throw refuse('suspended');
      if (!user.google_sub) await conn.query('UPDATE users SET google_sub = ? WHERE id = ?', [sub, user.id]);
    } else {
      const placement = await sponsorForSignup(conn, ref);
      if (placement.needsReferral) throw refuse('invite');
      const id = await createUser(conn, { email: normaliseEmail(email), sponsorId: placement.sponsor?.id ?? null, sponsorSource: placement.source, xpub: cfg.depositXpub });
      await conn.query('UPDATE users SET google_sub = ? WHERE id = ?', [sub, id]);
      await grantSignupRunCycles(conn, id); // free sign-up run cycle, in the same transaction as the account
      [[user]] = await conn.query('SELECT * FROM users WHERE id = ?', [id]);
      await legacyNoticeAtSignup(conn, user); // the old-account step by notice, when it is not shown at sign-up
      created = true;
    }
    if (!session) return { token: null, user, created };
    const token = randomToken();
    await conn.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY)',
      [sha256(token), user.id, cfg.sessionDays],
    );
    return { token, user, created };
  });
}

/**
 * Signs a member in with email and password. Returns { token, user }.
 * Members and staff alike.
 *
 * Wrong passwords are counted on the account (`users.pw_failed_count`), and at `MAX_PASSWORD_ATTEMPTS` the account stops
 * accepting passwords for `PASSWORD_LOCK_MINUTES`: the per-IP limit on the route cannot stop a distributed guess, and a
 * password is all that stands in front of a balance. A correct password clears the count. The emailed code still signs
 * the owner in while it is locked, so being locked out is never the same as losing the account.
 *
 * The reason for every refusal is logged, without the email or password, so a support question can be answered from
 * the log.
 */
export async function passwordLogin(ctx, { email: rawEmail, password }) {
  const { db, cfg } = ctx;
  const refuse = async (reason, userId = null) => {
    ctx.log?.info({ reason, userId }, 'password sign-in refused');
    await verifyAgainstNothing(String(password ?? ''));
    throw new AuthFailed();
  };
  const email = normaliseEmail(rawEmail);
  if (!email) return refuse('invalid_email');
  const user = await findUserByEmail(db, email);
  // The same refusal for an unknown email, no password set and a wrong password.
  if (!user) return refuse('unknown_email');
  if (!user.password_hash) return refuse('no_password_set', user.id);

  // Locked: refuse before the hash is even checked, so no guess gets through. The message says how long, because
  // otherwise the member has no way to tell a lock from a forgotten password.
  if (user.pw_locked_until && new Date(user.pw_locked_until) > new Date()) {
    const minutes = Math.max(1, Math.ceil((new Date(user.pw_locked_until) - Date.now()) / 60_000));
    ctx.log?.info({ reason: 'locked', userId: user.id }, 'password sign-in refused');
    throw new AuthFailed(
      `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or sign in with an emailed code.`,
      { reason: 'locked', retryAfterMinutes: minutes },
    );
  }
  if (typeof password !== 'string' || !password || password.length > PASSWORD_MAX) return refuse('bad_input', user.id);

  if (!(await verifyPassword(password, user.password_hash))) {
    // Count it, and lock at the limit. One statement, so two guesses arriving together cannot both read the same count
    // and slide past the limit.
    //
    // The two numbers come in as user variables, and this is not cosmetic: with plain placeholders MariaDB takes the
    // comparison's `?` as the INTERVAL count instead of the threshold, so the statement locks on the attempt *before*
    // the limit (4 wrong passwords locked a five-attempt account). A user variable cannot be misread that way, and the
    // SET and the UPDATE share one connection, so the values are the same statement's.
    //
    // The comparison is `>=` against the count *before* the increment: five wrong passwords leave
    // pw_failed_count = 5 and a lock, the fifth being the one that gets the "too many" answer.
    await db.query('SET @pw_limit = ?, @pw_lock_minutes = ?', [MAX_PASSWORD_ATTEMPTS, PASSWORD_LOCK_MINUTES]);
    await db.query(
      `UPDATE users SET pw_failed_count = pw_failed_count + 1,
              pw_locked_until = IF(pw_failed_count >= @pw_limit, UTC_TIMESTAMP() + INTERVAL @pw_lock_minutes MINUTE, NULL)
        WHERE id = ?`,
      [user.id],
    );
    const [[now]] = await db.query('SELECT pw_failed_count, pw_locked_until FROM users WHERE id = ?', [user.id]);
    if (now?.pw_locked_until && new Date(now.pw_locked_until) > new Date()) {
      ctx.log?.warn({ userId: user.id, failures: now.pw_failed_count }, 'password sign-in locked');
      throw new AuthFailed(
        `Too many wrong passwords. Try again in ${PASSWORD_LOCK_MINUTES} minutes, or sign in with an emailed code.`,
        { reason: 'locked', retryAfterMinutes: PASSWORD_LOCK_MINUTES },
      );
    }
    return refuse('wrong_password', user.id);
  }
  if (user.suspended_at) throw Object.assign(new Error('This account is suspended. Contact support.'), { statusCode: 403 });

  // The right password: the count starts again from zero, and any lock from a previous run is gone.
  if (user.pw_failed_count || user.pw_locked_until) {
    await db.query('UPDATE users SET pw_failed_count = 0, pw_locked_until = NULL WHERE id = ?', [user.id]);
  }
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
  const problem = passwordProblem(password, { email: user.email });
  if (problem) throw new ValidationError(problem);

  // Changing a password needs an emailed code from the last few minutes. For staff the same goes for the first
  // password: it opens the back office, so a stolen cookie alone must not be able to add one.
  if (user.password_hash || STAFF_ROLES.includes(user.role)) {
    const otpAt = user.session_otp_at ? new Date(user.session_otp_at) : null;
    if (!otpAt || Date.now() - otpAt.getTime() > RESET_WINDOW_MINUTES * 60_000) {
      throw Object.assign(new Error('To set or change your password, sign out and request a new code first.'), { statusCode: 403 });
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

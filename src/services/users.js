import { depositAddressFor } from '../lib/wallet.js';
import { ValidationError } from './settings.js';
import { notify, maskEmail } from './notify.js';

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const RESERVED = new Set([
  'admin', 'administrator', 'superadmin', 'root', 'support', 'help', 'system', 'allicoin', 'alli',
  'allirun', 'official', 'staff', 'moderator', 'mod', 'api', 'www', 'mail', 'security', 'treasury',
  'null', 'undefined', 'me', 'login', 'logout', 'signup', 'register', 'r',
]);

export function validateUsername(name) {
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    throw new ValidationError('Username must be 3–20 characters: letters, numbers and _ only');
  }
  if (RESERVED.has(name.toLowerCase())) throw new ValidationError('That username is reserved');
  return name;
}

export function normaliseEmail(email) {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  // Deliberately loose: the emailed code is the real verification.
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  return e;
}

export async function findUserByEmail(db, email) {
  const [rows] = await db.query('SELECT * FROM users WHERE email = ?', [email]);
  return rows[0] || null;
}

export async function findUserByUsername(db, username) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) return null;
  const [rows] = await db.query('SELECT * FROM users WHERE username = ?', [username]);
  return rows[0] || null;
}

export async function getUser(db, id) {
  const [rows] = await db.query('SELECT * FROM users WHERE id = ?', [id]);
  return rows[0] || null;
}

/**
 * Creates a user (with balance row and deposit address). The sponsor is set at creation; afterwards it changes only
 * through services/sponsor.js (recorded in sponsor_changes). Caller supplies a connection inside a transaction.
 */
export async function createUser(conn, { email, sponsorId = null, sponsorSource = null, xpub }) {
  const [res] = await conn.query(
    'INSERT INTO users (email, sponsor_id, sponsor_source) VALUES (?, ?, ?)',
    [email, sponsorId, sponsorId ? sponsorSource ?? 'invite' : null],
  );
  const id = Number(res.insertId);
  await conn.query('INSERT INTO balances (user_id) VALUES (?)', [id]);
  if (xpub) {
    // The user id doubles as the HD index, so every user gets a distinct, reproducible address.
    await conn.query('UPDATE users SET deposit_address = ? WHERE id = ?', [depositAddressFor(xpub, id), id]);
  }
  if (sponsorId) {
    const viaInvite = (sponsorSource ?? 'invite') === 'invite';
    await notify(conn, sponsorId, {
      kind: 'team_signup', title: 'New member in your team',
      body: viaInvite
        ? `${maskEmail(email)} just joined ALLI APP with your invite link. You earn commission when they buy a membership.`
        : `${maskEmail(email)} just joined ALLI APP and was placed in your team. You earn commission when they buy a membership.`,
      link: '/referrals/run', cta: 'See your team',
    });
  }
  return id;
}

/** Usernames are set once. Returns the stored username. */
export async function setUsername(db, userId, username) {
  validateUsername(username);
  try {
    const [res] = await db.query(
      'UPDATE users SET username = ? WHERE id = ? AND username IS NULL',
      [username, userId],
    );
    if (res.affectedRows === 0) throw new ValidationError('Your username is already set and cannot be changed');
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new ValidationError('That username is taken');
    throw err;
  }
  return username;
}

export function isActiveMember(user, now = new Date()) {
  return !!user.membership_expires_at && new Date(user.membership_expires_at) > now;
}

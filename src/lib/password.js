import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

// OWASP's scrypt guidance: N=2^15, r=8, p=3 (32 MiB). The cost is stored with each hash, so raising it
// later does not lock anyone out.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEYLEN = 32;

export const PASSWORD_MAX = 128;

/**
 * The shortest password accepted: 8 characters. Below that a password falls to a guessing tool in minutes, and the
 * only thing standing between it and a member's balance is this check.
 */
export const PASSWORD_MIN = 8;

/**
 * Refused whatever its length: the passwords that fill the top of every breach list. Checked case-insensitively,
 * and against the local part of the member's own email, so "somchai1" is refused for somchai@….
 */
const WEAK = new Set([
  'password', 'password1', 'password12', 'password123', 'passw0rd', 'p@ssw0rd', 'p@ssword',
  '12345678', '123456789', '1234567890', '87654321', '11111111', '00000000', 'abcd1234', 'abc12345',
  'qwertyui', 'qwerty123', 'qwertyuiop', 'asdfghjk', 'zxcvbnm1', '1qaz2wsx', 'iloveyou', 'letmein1',
  'welcome1', 'welcome123', 'admin123', 'administrator', 'football1', 'baseball1', 'sunshine1',
  'princess1', 'dragon123', 'monkey123', 'trustno1', 'superman1', 'batman123', 'starwars1',
  'alli1234', 'alliapp123', 'allirun123',
]);

/** The email's local part, lowercased and stripped of anything that is not a letter or a digit. */
function localPart(email) {
  const at = String(email ?? '').indexOf('@');
  return (at > 0 ? String(email).slice(0, at) : '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Returns why a password cannot be used, or null when it can. The message is shown to the member as it is, so each
 * one says what to do next.
 *
 * `email` is optional but every caller that has one passes it: a password built from the member's own address is the
 * first thing anyone else would try. The rules are checked in the order a member can act on them, so the shortest
 * problem is reported first rather than a list.
 */
export function passwordProblem(password, { email = null } = {}) {
  if (typeof password !== 'string' || !password) return 'Enter a password';
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters`;
  if (!/[A-Za-z]/.test(password)) return 'Use at least one letter';
  if (!/[0-9]/.test(password)) return 'Use at least one number';
  const lower = password.toLowerCase();
  if (WEAK.has(lower)) return 'That password is too common. Choose another one.';
  if (/^(.)\1+$/.test(password)) return 'That password repeats one character. Choose another one.';
  const local = localPart(email);
  if (local && local.length >= 3 && (lower.includes(local) || local.includes(lower))) {
    return 'Do not use your email address as your password';
  }
  return null;
}

const derive = (password, salt, { N, r, p }) =>
  scryptAsync(password.normalize('NFKC'), salt, KEYLEN, { N, r, p, maxmem: 256 * N * r });

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, hash] = String(stored ?? '').split('$');
  if (scheme !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const key = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p) });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

let dummy;
/** Spends the same time as a real check, so an unknown email is not faster to refuse than a wrong password. */
export async function verifyAgainstNothing(password) {
  dummy ??= hashPassword(randomBytes(12).toString('hex'));
  await verifyPassword(password, await dummy);
  return false;
}

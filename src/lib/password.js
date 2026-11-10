import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

// OWASP's scrypt guidance: N=2^15, r=8, p=3 (32 MiB). The cost is stored with each hash, so raising it
// later does not lock anyone out.
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEYLEN = 32;

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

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

/** Length is what matters (NIST 800-63B): no composition rules. Returns null when fine, otherwise why not. */
export function passwordProblem(password, email) {
  if (typeof password !== 'string') return 'Enter a password';
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters`;
  if (email && password.toLowerCase() === String(email).toLowerCase()) return 'Your password cannot be your email address';
  return null;
}

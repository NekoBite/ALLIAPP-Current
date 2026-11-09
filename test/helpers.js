import mysql from 'mysql2/promise';
import { HDNodeWallet } from 'ethers';
import { loadConfig } from '../src/config.js';
import { createPool, withTx } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { buildApp } from '../src/app.js';
import { createUser } from '../src/services/users.js';
import { post } from '../src/services/ledger.js';
import { toUnits } from '../src/lib/money.js';
import { encrypt, decrypt, totpAt } from '../src/lib/crypto.js';

// Well-known test mnemonic (Hardhat/Anvil). Never use for real funds.
export const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
export const TEST_XPUB = HDNodeWallet.fromPhrase(TEST_MNEMONIC, undefined, "m/44'/60'/0'").neuter().extendedKey;

const TEST_DB = process.env.TEST_DB_NAME || 'allirun_test';

export async function setup() {
  // Every test request comes from one IP, so the production rate limits are raised here.
  const cfg = loadConfig({ depositXpub: TEST_XPUB, authRateLimit: 100_000, rateLimitPerMinute: 100_000, loginCodesPerHour: 100_000 });
  cfg.db = { ...cfg.db, database: TEST_DB, password: process.env.DB_PASSWORD ?? 'test' };
  const admin = await mysql.createConnection({ ...cfg.db, database: undefined });
  await admin.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${TEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.end();
  await migrate(cfg.db, { log: () => {} });

  const db = createPool(cfg.db);
  const sent = [];
  const mailer = { async send(m) { sent.push(m); } };
  const ctx = { cfg, db, mailer };
  const app = await buildApp(ctx, { logger: false });
  return { cfg, db, ctx, app, sent, async close() { await app.close(); await db.end(); } };
}

/** Creates a user directly (bypassing email), with optional sponsor, username and balance. */
export async function makeUser(t, { email, username = null, sponsorId = null, balance = '0', activeDays = null }) {
  return withTx(t.db, async (conn) => {
    const id = await createUser(conn, { email, sponsorId, xpub: t.cfg.depositXpub });
    if (username) await conn.query('UPDATE users SET username = ? WHERE id = ?', [username, id]);
    if (activeDays !== null) {
      await conn.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() + INTERVAL ? DAY WHERE id = ?', [activeDays, id]);
    }
    if (balance !== '0') await post(conn, { userId: id, amount: toUnits(balance), kind: 'adjustment' });
    return id;
  });
}

/** Signs a user in through the real email-code flow and returns their session cookie header. */
export async function login(t, email, ref) {
  await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email } });
  const mail = t.sent.filter((m) => m.to === email.trim().toLowerCase()).at(-1);
  const code = mail.subject.match(/(\d{6})/)[1];
  const res = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email, code, ref } });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.body}`);
  const sid = res.cookies.find((c) => c.name === 'sid').value;
  return { cookie: `sid=${sid}`, body: res.json() };
}

export async function balance(t, userId) {
  const [[r]] = await t.db.query('SELECT available FROM balances WHERE user_id = ?', [userId]);
  return r.available;
}

export const STAFF_TOTP = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
export const staffTotpNow = (secret = STAFF_TOTP) => totpAt(secret, Math.floor(Date.now() / 30_000));

/**
 * Makes an existing user staff (with 2FA enrolled) and signs them in through the real
 * email-code + 2FA flow. Returns { cookie }.
 */
export async function staffLogin(t, email, { role = 'admin', permissions = null } = {}) {
  const perms = role === 'superadmin' ? null : JSON.stringify(permissions ?? [
    'members.view', 'members.manage', 'withdrawals.process', 'finance.view',
    'commission.edit', 'settings.edit', 'wallet.view', 'audit.view',
  ]);
  const [[u]] = await t.db.query('SELECT totp_secret_enc FROM users WHERE email = ?', [email]);
  await t.db.query('UPDATE users SET role = ?, permissions = ?, totp_secret_enc = ? WHERE email = ?', [
    role, perms, u?.totp_secret_enc ?? encrypt(t.cfg.appSecret, STAFF_TOTP), email,
  ]);
  const { cookie } = await login(t, email);
  const secret = u?.totp_secret_enc ? decrypt(t.cfg.appSecret, u.totp_secret_enc) : STAFF_TOTP;
  const r = await t.app.inject({ method: 'POST', url: '/api/admin/2fa/verify', headers: { cookie }, payload: { code: staffTotpNow(secret) } });
  if (r.statusCode !== 200) throw new Error(`2FA verify failed: ${r.body}`);
  return { cookie };
}

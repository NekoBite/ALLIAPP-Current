import { verifyMessage } from 'ethers';
import { randomBytes } from 'node:crypto';
import { withTx } from '../db.js';
import { decrypt, verifyTotp } from '../lib/crypto.js';
import { normaliseAddress } from '../lib/wallet.js';
import { ValidationError } from './settings.js';
import { audit } from './audit.js';

class Forbidden extends Error {
  constructor(m) { super(m); this.statusCode = 403; }
}

const CHALLENGE_MINUTES = 15;

/** Promotes any pending change whose waiting period is over, then returns the current treasury. */
export async function currentTreasury(db) {
  await db.query(
    `UPDATE treasury_changes SET status = 'applied', applied_at = UTC_TIMESTAMP()
      WHERE status = 'pending' AND effective_at <= UTC_TIMESTAMP()`,
  );
  const [rows] = await db.query(
    `SELECT id, address, applied_at, effective_at FROM treasury_changes
      WHERE status = 'applied' ORDER BY effective_at DESC, id DESC LIMIT 1`,
  );
  return rows[0] || null;
}

export async function pendingTreasuryChanges(db) {
  const [rows] = await db.query(
    `SELECT t.id, t.address, t.requested_at, t.effective_at, u.email AS requested_by_email
       FROM treasury_changes t LEFT JOIN users u ON u.id = t.requested_by
      WHERE t.status = 'pending' ORDER BY t.id`,
  );
  return rows;
}

/** Initial treasury, set from the server command line before launch. Takes effect immediately. */
export async function setInitialTreasury(db, address) {
  const addr = normaliseAddress(address);
  if (!addr) throw new ValidationError('Not a valid address');
  const existing = await currentTreasury(db);
  if (existing) throw new ValidationError('A treasury is already set — use the admin panel to change it');
  await db.query(
    `INSERT INTO treasury_changes (address, status, effective_at, applied_at)
     VALUES (?, 'applied', UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [addr],
  );
  await audit(db, { action: 'treasury.initial', details: { address: addr } });
  return addr;
}

function assertSuperadminStepUp(cfg, admin, totpCode) {
  if (admin.role !== 'superadmin') throw new Forbidden('Only a superadmin can change the treasury');
  if (!admin.totp_secret_enc) throw new Forbidden('Set up two-factor authentication first');
  const ageMin = (Date.now() - new Date(admin.session_created_at).getTime()) / 60_000;
  if (!(ageMin <= cfg.recentAuthMinutes)) {
    throw new Forbidden(`For security, sign in again (within the last ${cfg.recentAuthMinutes} minutes) before changing the treasury`);
  }
  if (!verifyTotp(decrypt(cfg.appSecret, admin.totp_secret_enc), totpCode)) {
    throw new Forbidden('Incorrect two-factor code');
  }
}

/**
 * Step 1: issue a message for the new treasury wallet to sign. Signing proves the superadmin
 * controls that wallet, which also rules out typos and pasted-wrong addresses.
 */
export async function createTreasuryChallenge(ctx, admin, address) {
  if (admin.role !== 'superadmin') throw new Forbidden('Only a superadmin can change the treasury');
  const addr = normaliseAddress(address);
  if (!addr) throw new ValidationError('Not a valid BNB Chain address');
  const nonce = randomBytes(16).toString('hex');
  const message = [
    'ALLI Run treasury change',
    `New treasury address: ${addr}`,
    `Requested by: ${admin.email}`,
    `Nonce: ${nonce}`,
  ].join('\n');
  await ctx.db.query(
    `INSERT INTO treasury_challenges (nonce, requested_by, address, message, expires_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP() + INTERVAL ? MINUTE)`,
    [nonce, admin.id, addr, message, CHALLENGE_MINUTES],
  );
  return { nonce, message, address: addr };
}

/** Step 2: submit the signature + 2FA code. The change is scheduled, not applied. */
export async function requestTreasuryChange(ctx, admin, { nonce, signature, totpCode, ip = null }) {
  const { db, cfg, mailer } = ctx;
  assertSuperadminStepUp(cfg, admin, totpCode);

  const change = await withTx(db, async (conn) => {
    const [[ch]] = await conn.query(
      `SELECT * FROM treasury_challenges WHERE nonce = ? AND requested_by = ? AND used_at IS NULL
         AND expires_at > UTC_TIMESTAMP() FOR UPDATE`,
      [String(nonce ?? ''), admin.id],
    );
    if (!ch) throw new ValidationError('Signing request expired. Start again.');

    let signer;
    try { signer = verifyMessage(ch.message, String(signature ?? '')); } catch { signer = null; }
    if (!signer || signer !== ch.address) {
      throw new ValidationError('Signature does not match the new treasury address');
    }
    await conn.query('UPDATE treasury_challenges SET used_at = UTC_TIMESTAMP() WHERE nonce = ?', [ch.nonce]);

    const [res] = await conn.query(
      `INSERT INTO treasury_changes (address, status, signature, message, requested_by, effective_at)
       VALUES (?, 'pending', ?, ?, ?, UTC_TIMESTAMP() + INTERVAL ? HOUR)`,
      [ch.address, signature, ch.message, admin.id, cfg.treasuryChangeDelayHours],
    );
    const [[row]] = await conn.query('SELECT * FROM treasury_changes WHERE id = ?', [res.insertId]);
    return row;
  });

  await audit(db, { actorId: admin.id, ip, action: 'treasury.change_requested', details: { id: change.id, address: change.address, effectiveAt: change.effective_at } });
  await notifySuperadmins(ctx, {
    subject: 'ALLI Run: treasury address change requested',
    text: [
      `${admin.email} requested a treasury change to:`,
      change.address,
      '',
      `It takes effect at ${new Date(change.effective_at).toISOString()} (UTC).`,
      'If you did not expect this, sign in to the admin panel and cancel it immediately.',
    ].join('\n'),
  });
  return change;
}

export async function cancelTreasuryChange(ctx, admin, id, ip = null) {
  if (admin.role !== 'superadmin') throw new Forbidden('Only a superadmin can cancel a treasury change');
  const [res] = await ctx.db.query(
    `UPDATE treasury_changes SET status = 'cancelled', cancelled_by = ?, cancelled_at = UTC_TIMESTAMP()
      WHERE id = ? AND status = 'pending' AND effective_at > UTC_TIMESTAMP()`,
    [admin.id, id],
  );
  if (res.affectedRows === 0) throw new ValidationError('No pending change with that id (it may already be in effect)');
  await audit(ctx.db, { actorId: admin.id, ip, action: 'treasury.change_cancelled', details: { id } });
  await notifySuperadmins(ctx, {
    subject: 'ALLI Run: treasury change cancelled',
    text: `${admin.email} cancelled pending treasury change #${id}.`,
  });
}

async function notifySuperadmins({ db, mailer, log }, msg) {
  const [admins] = await db.query("SELECT email FROM users WHERE role = 'superadmin'");
  const extra = (process.env.TREASURY_ALERT_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const to of new Set([...admins.map((a) => a.email), ...extra])) {
    try { await mailer.send({ to, ...msg }); } catch (err) { log?.error?.({ err, to }, 'treasury alert email failed'); }
  }
}

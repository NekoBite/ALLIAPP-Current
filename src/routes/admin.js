import { currentSettings, saveSettings, ValidationError } from '../services/settings.js';
import {
  currentTreasury, pendingTreasuryChanges, createTreasuryChallenge, requestTreasuryChange, cancelTreasuryChange,
} from '../services/treasury.js';
import { audit } from '../services/audit.js';
import { encrypt, decrypt, newTotpSecret, verifyTotp } from '../lib/crypto.js';

export default async function adminRoutes(app) {
  const { ctx } = app;
  const { db, cfg } = ctx;
  const admin = { preHandler: app.requireRole('admin') };
  const superadmin = { preHandler: app.requireRole('superadmin') };
  const support = { preHandler: app.requireRole('support') };

  // ---- Overview ----
  app.get('/stats', support, async () => {
    const [[s]] = await db.query(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM users WHERE membership_expires_at > UTC_TIMESTAMP()) AS activeMembers,
              (SELECT COALESCE(SUM(amount),0) FROM deposits) AS totalDeposits,
              (SELECT COALESCE(SUM(price),0) FROM purchases) AS totalSales,
              (SELECT COALESCE(SUM(commission_total),0) FROM purchases) AS totalCommissions,
              (SELECT COALESCE(SUM(available),0) FROM balances) AS userBalances`,
    );
    return s;
  });

  app.get('/users', support, async (req) => {
    const q = String(req.query.q ?? '').trim();
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const [rows] = await db.query(
      `SELECT u.id, u.email, u.username, u.role, u.membership_expires_at, u.run_cycles, u.created_at,
              s.username AS sponsor_username, b.available AS balance
         FROM users u LEFT JOIN users s ON s.id = u.sponsor_id LEFT JOIN balances b ON b.user_id = u.id
        WHERE ? = '' OR u.email LIKE ? OR u.username LIKE ?
        ORDER BY u.id DESC LIMIT 200`,
      [q, like, like],
    );
    return rows;
  });

  // ---- Prices & commissions (versioned; every change is audited) ----
  app.get('/settings', admin, async () => currentSettings(db));

  app.put('/settings', admin, async (req) => saveSettings(db, {
    config: req.body?.config, note: req.body?.note ?? null, actorId: req.user.id, ip: req.ip,
  }));

  app.get('/settings/history', admin, async () => {
    const [rows] = await db.query(
      `SELECT c.id, c.config, c.note, c.created_at, u.email AS created_by
         FROM config_versions c LEFT JOIN users u ON u.id = c.created_by ORDER BY c.id DESC LIMIT 50`,
    );
    return rows;
  });

  // ---- Roles (superadmin only) ----
  app.put('/users/:id/role', superadmin, async (req) => {
    const role = req.body?.role;
    if (!['user', 'support', 'admin', 'superadmin'].includes(role)) throw new ValidationError('Unknown role');
    const id = Number(req.params.id);
    if (id === req.user.id) throw new ValidationError('You cannot change your own role');
    await db.query('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'user.role', details: { userId: id, role } });
    return { ok: true };
  });

  // ---- Two-factor authentication (needed for treasury changes) ----
  app.post('/2fa/setup', admin, async (req) => {
    if (req.user.totp_secret_enc) throw new ValidationError('Two-factor is already enabled');
    const secret = newTotpSecret();
    await db.query('UPDATE users SET totp_pending_enc = ? WHERE id = ?', [encrypt(cfg.appSecret, secret), req.user.id]);
    const label = encodeURIComponent(`ALLI Run:${req.user.email}`);
    return { secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=ALLI%20Run` };
  });

  app.post('/2fa/confirm', admin, async (req) => {
    if (!req.user.totp_pending_enc) throw new ValidationError('Start two-factor setup first');
    const secret = decrypt(cfg.appSecret, req.user.totp_pending_enc);
    if (!verifyTotp(secret, req.body?.code)) throw new ValidationError('Incorrect code');
    await db.query(
      'UPDATE users SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL WHERE id = ?', [req.user.id],
    );
    await audit(db, { actorId: req.user.id, ip: req.ip, action: '2fa.enabled' });
    return { ok: true };
  });

  // ---- Treasury ----
  app.get('/treasury', admin, async () => ({
    current: await currentTreasury(db),
    pending: await pendingTreasuryChanges(db),
    delayHours: cfg.treasuryChangeDelayHours,
  }));

  app.post('/treasury/challenge', superadmin, async (req) => createTreasuryChallenge(ctx, req.user, req.body?.address));

  app.post('/treasury/change', superadmin, async (req) => requestTreasuryChange(ctx, req.user, {
    nonce: req.body?.nonce, signature: req.body?.signature, totpCode: req.body?.totpCode, ip: req.ip,
  }));

  app.post('/treasury/:id/cancel', superadmin, async (req) => {
    await cancelTreasuryChange(ctx, req.user, Number(req.params.id), req.ip);
    return { ok: true };
  });

  app.get('/audit', superadmin, async () => {
    const [rows] = await db.query(
      `SELECT a.id, a.action, a.details, a.ip, a.created_at, u.email AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT 200`,
    );
    return rows;
  });
}

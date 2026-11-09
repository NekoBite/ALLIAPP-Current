import { withTx } from '../db.js';
import { normaliseEmail, findUserByEmail, createUser } from './users.js';
import { ValidationError } from './settings.js';
import { audit } from './audit.js';
import { decrypt, verifyTotp } from '../lib/crypto.js';

/** Everything an 'admin' can be granted. A 'superadmin' has all of these plus staff and treasury control. */
export const PERMISSIONS = Object.freeze({
  'members.view': 'View members',
  'members.manage': 'Manage members (suspend / restore)',
  'withdrawals.process': 'Approve and reject withdrawals',
  'finance.view': 'View finance, commissions and reports',
  'commission.edit': 'Edit membership price and commission rates',
  'settings.edit': 'Edit system settings (withdrawal limits, maintenance, sign-up rules)',
  'wallet.view': 'View payout wallet and treasury',
  'audit.view': 'View audit logs',
});

export const STAFF_ROLES = ['admin', 'superadmin'];

/**
 * Second factor for actions that move money or change who can: approving withdrawals, balance
 * adjustments, treasury changes. Does nothing when ADMIN_2FA=off (testing mode).
 */
export function assertSecondFactor(cfg, user, code) {
  if (!cfg.adminRequire2fa) return;
  const deny = (m) => Object.assign(new Error(m), { statusCode: 403 });
  if (!user.totp_secret_enc) throw deny('Set up two-factor authentication first');
  if (!verifyTotp(decrypt(cfg.appSecret, user.totp_secret_enc), code)) throw deny('Incorrect two-factor code');
}

export function permissionsOf(user) {
  if (!user || !STAFF_ROLES.includes(user.role)) return [];
  if (user.role === 'superadmin') return Object.keys(PERMISSIONS);
  const raw = typeof user.permissions === 'string' ? JSON.parse(user.permissions) : user.permissions;
  return (Array.isArray(raw) ? raw : []).filter((p) => p in PERMISSIONS);
}

export const can = (user, permission) => permissionsOf(user).includes(permission);

function cleanPermissions(list) {
  if (!Array.isArray(list)) throw new ValidationError('permissions must be a list');
  const unknown = list.filter((p) => !(p in PERMISSIONS));
  if (unknown.length) throw new ValidationError(`Unknown permission: ${unknown.join(', ')}`);
  return [...new Set(list)];
}

export async function listStaff(db) {
  const [rows] = await db.query(
    `SELECT id, email, display_name, role, permissions, suspended_at, created_at,
            totp_secret_enc IS NOT NULL AS has_2fa
       FROM users WHERE role IN ('admin','superadmin') ORDER BY role DESC, id`,
  );
  return rows.map((r) => ({ ...r, permissions: permissionsOf(r), has_2fa: !!r.has_2fa }));
}

/**
 * Adds a staff member by email. If they have never signed in, an account is created so they can
 * sign in with an emailed code; they must set up 2FA before the back office opens for them.
 */
export async function addStaff(ctx, actor, { email: rawEmail, role = 'admin', permissions = [], displayName = null, ip = null }) {
  const email = normaliseEmail(rawEmail);
  if (!email) throw new ValidationError('Enter a valid email');
  if (!STAFF_ROLES.includes(role)) throw new ValidationError('Role must be admin or superadmin');
  const perms = role === 'superadmin' ? null : cleanPermissions(permissions);

  const id = await withTx(ctx.db, async (conn) => {
    let user = await findUserByEmail(conn, email);
    if (user && STAFF_ROLES.includes(user.role)) throw new ValidationError('That person is already staff');
    const uid = user ? user.id : await createUser(conn, { email, xpub: ctx.cfg.depositXpub });
    await conn.query(
      'UPDATE users SET role = ?, permissions = ?, display_name = ? WHERE id = ?',
      [role, perms ? JSON.stringify(perms) : null, displayName ? String(displayName).slice(0, 100) : null, uid],
    );
    return uid;
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'staff.add', details: { userId: id, email, role, permissions: perms } });
  return { id };
}

export async function updateStaff(ctx, actor, { id, role, permissions, ip = null }) {
  if (id === actor.id) throw new ValidationError('You cannot change your own access');
  const [[target]] = await ctx.db.query('SELECT id, role, permissions FROM users WHERE id = ?', [id]);
  if (!target || !STAFF_ROLES.includes(target.role)) throw Object.assign(new Error('Staff member not found'), { statusCode: 404 });

  const next = { role: target.role, permissions: permissionsOf(target) };
  if (role !== undefined) {
    if (![...STAFF_ROLES, 'user'].includes(role)) throw new ValidationError('Unknown role');
    next.role = role;
  }
  if (permissions !== undefined) next.permissions = cleanPermissions(permissions);
  if (target.role === 'superadmin' && next.role !== 'superadmin') await assertNotLastSuperadmin(ctx.db, id);

  await ctx.db.query('UPDATE users SET role = ?, permissions = ? WHERE id = ?', [
    next.role, next.role === 'admin' ? JSON.stringify(next.permissions) : null, id,
  ]);
  if (next.role === 'user') await ctx.db.query('UPDATE sessions SET mfa_verified_at = NULL WHERE user_id = ?', [id]);
  await audit(ctx.db, {
    actorId: actor.id, ip, action: 'staff.update',
    details: { userId: id, before: { role: target.role, permissions: permissionsOf(target) }, after: next },
  });
  return { ok: true };
}

/** Clears a staff member's 2FA (lost phone). They must set it up again before using the back office. */
export async function resetStaff2fa(ctx, actor, { id, ip = null }) {
  if (id === actor.id) throw new ValidationError('Ask another superadmin to reset your own 2FA');
  const [res] = await ctx.db.query(
    "UPDATE users SET totp_secret_enc = NULL, totp_pending_enc = NULL WHERE id = ? AND role IN ('admin','superadmin')", [id],
  );
  if (!res.affectedRows) throw Object.assign(new Error('Staff member not found'), { statusCode: 404 });
  await ctx.db.query('UPDATE sessions SET mfa_verified_at = NULL WHERE user_id = ?', [id]);
  await audit(ctx.db, { actorId: actor.id, ip, action: 'staff.reset_2fa', details: { userId: id } });
  return { ok: true };
}

async function assertNotLastSuperadmin(db, id) {
  const [[{ n }]] = await db.query(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'superadmin' AND suspended_at IS NULL AND id <> ?", [id],
  );
  if (n === 0) throw new ValidationError('This is the last superadmin. Promote someone else first.');
}

/** Suspend or restore any account (member or staff). Suspended accounts are signed out everywhere. */
export async function setSuspended(ctx, actor, { id, suspended, reason = null, ip = null }) {
  if (id === actor.id) throw new ValidationError('You cannot suspend yourself');
  const [[target]] = await ctx.db.query('SELECT id, role FROM users WHERE id = ?', [id]);
  if (!target) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
  if (STAFF_ROLES.includes(target.role) && actor.role !== 'superadmin') {
    throw Object.assign(new Error('Only a superadmin can suspend staff'), { statusCode: 403 });
  }
  if (suspended) {
    if (!String(reason ?? '').trim()) throw new ValidationError('Give a reason for the suspension');
    if (target.role === 'superadmin') await assertNotLastSuperadmin(ctx.db, id);
    await ctx.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP(), suspended_reason = ? WHERE id = ?', [String(reason).slice(0, 500), id]);
    await ctx.db.query('DELETE FROM sessions WHERE user_id = ?', [id]);
  } else {
    await ctx.db.query('UPDATE users SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?', [id]);
  }
  await audit(ctx.db, { actorId: actor.id, ip, action: suspended ? 'member.suspend' : 'member.restore', details: { userId: id, reason } });
  return { ok: true };
}

import { withTx } from '../db.js';
import { currentSettings, ValidationError } from './settings.js';
import { audit } from './audit.js';

/**
 * Alli stars. For now a balance that staff can change; there is no automatic earning and no redemption yet.
 * Every change is one row in star_entries plus the matching update of users.stars, in one transaction.
 * Stars are not money here: no ledger entry, no commission, no revenue.
 */

const clean = (v, max, what) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new ValidationError(`${what} must be at most ${max} characters`);
  return s;
};

/**
 * Adds (positive) or removes (negative) stars for a member. Staff permission is checked by the route.
 *
 *   change    whole number, not zero, within settings.maxStarAdjustment
 *   reason    required, internal (audit log and staff view only)
 *   note      optional, shown to the member in their history
 *   expected  optional: the member's stars as the admin saw them. If they have changed since, the change is
 *             refused (409) instead of overwriting that.
 *
 * Returns { before, after }.
 */
export async function adjustStars(ctx, actor, { userId, change, reason, note, expected, ip }) {
  if (!Number.isInteger(change) || change === 0) throw new ValidationError('Enter a whole number of stars to add or remove, e.g. 5 or -2');
  const why = clean(reason, 300, 'Reason');
  if (!why) throw new ValidationError('Give a reason for the change');
  const memberNote = clean(note, 200, 'Note to member') || null;
  if (expected !== undefined && expected !== null && !Number.isInteger(expected)) throw new ValidationError('expected must be a whole number');

  const result = await withTx(ctx.db, async (conn) => {
    const { id: versionId, config } = await currentSettings(conn);
    if (Math.abs(change) > config.maxStarAdjustment) {
      throw new ValidationError(`One change can add or remove at most ${config.maxStarAdjustment} stars`);
    }
    const [[u]] = await conn.query('SELECT id, stars FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    const before = Number(u.stars);
    if (expected !== undefined && expected !== null && expected !== before) {
      throw Object.assign(new Error(`This member's stars changed (now ${before}). Reload and try again.`), { statusCode: 409 });
    }
    const after = before + change;
    if (after < 0) throw new ValidationError(`The member only has ${before} stars, so ${-change} cannot be removed`);
    await conn.query('UPDATE users SET stars = ? WHERE id = ?', [after, userId]);
    await conn.query(
      `INSERT INTO star_entries (user_id, kind, amount, balance_after, reason, note, actor_id, config_version_id)
       VALUES (?, 'admin_adjustment', ?, ?, ?, ?, ?, ?)`,
      [userId, change, after, why, memberNote, actor.id, versionId],
    );
    return { before, after };
  }, { isolation: 'READ COMMITTED' });

  await audit(ctx.db, {
    actorId: actor.id, ip, action: 'member.adjust_stars',
    details: { userId, change, before: result.before, after: result.after, reason: why, note: memberNote },
  });
  return result;
}

/** What the member sees: no internal reason, no staff identity. */
export async function memberStarHistory(db, userId, limit = 100) {
  const [rows] = await db.query(
    'SELECT id, kind, amount, balance_after, note, created_at FROM star_entries WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    [userId, limit],
  );
  return rows;
}

/** What staff see: includes the internal reason and who made the change. */
export async function staffStarHistory(db, userId, limit = 100) {
  const [rows] = await db.query(
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.reason, e.note, e.created_at,
            COALESCE(a.display_name, a.email) AS actor
       FROM star_entries e LEFT JOIN users a ON a.id = e.actor_id
      WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return rows;
}

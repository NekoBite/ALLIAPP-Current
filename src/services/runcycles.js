import { withTx } from '../db.js';
import { currentSettings, ValidationError } from './settings.js';
import { audit } from './audit.js';

/**
 * Run cycles that were not bought: the free sign-up grant and manual changes by staff.
 * Every change is one row in run_cycle_entries plus the matching update of users.run_cycles, in one transaction.
 * None of this is revenue and none of it pays commission (bought run cycles live in `purchases`).
 */

/**
 * Gives a brand-new member the free sign-up run cycles from the current settings. Call it inside the same
 * transaction that creates the account, so the account and its free run cycle exist together or not at all.
 * UNIQUE (user_id, grant_key) makes a second grant impossible. Returns the number granted (0 when switched off).
 */
export async function grantSignupRunCycles(conn, userId) {
  const settings = await currentSettings(conn);
  const n = settings.config.signupRunCycles;
  if (!n) return 0;
  await conn.query('UPDATE users SET run_cycles = run_cycles + ? WHERE id = ?', [n, userId]);
  const [[u]] = await conn.query('SELECT run_cycles FROM users WHERE id = ?', [userId]);
  await conn.query(
    `INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, grant_key, config_version_id)
     VALUES (?, 'signup', ?, ?, 'signup', ?)`,
    [userId, n, u.run_cycles, settings.id],
  );
  return n;
}

const clean = (v, max, what) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new ValidationError(`${what} must be at most ${max} characters`);
  return s;
};

/**
 * Adds (positive) or removes (negative) run cycles for a member. Staff permission is checked by the route.
 *
 *   change    whole number, not zero, within settings.maxRunCycleAdjustment
 *   reason    required, internal (audit log and staff view only)
 *   note      optional, shown to the member in their history
 *   expected  optional: the member's run cycles as the admin saw them. If they have changed since (for example
 *             the member just bought a membership), the change is refused instead of overwriting that.
 *
 * Returns { before, after }.
 */
export async function adjustRunCycles(ctx, actor, { userId, change, reason, note, expected, ip }) {
  if (!Number.isInteger(change) || change === 0) throw new ValidationError('Enter a whole number of run cycles to add or remove, e.g. 5 or -2');
  const why = clean(reason, 300, 'Reason');
  if (!why) throw new ValidationError('Give a reason for the change');
  const memberNote = clean(note, 200, 'Note to member') || null;
  if (expected !== undefined && expected !== null && !Number.isInteger(expected)) throw new ValidationError('expected must be a whole number');

  const result = await withTx(ctx.db, async (conn) => {
    const { id: versionId, config } = await currentSettings(conn);
    if (Math.abs(change) > config.maxRunCycleAdjustment) {
      throw new ValidationError(`One change can add or remove at most ${config.maxRunCycleAdjustment} run cycles`);
    }
    const [[u]] = await conn.query('SELECT id, run_cycles FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    const before = Number(u.run_cycles);
    if (expected !== undefined && expected !== null && expected !== before) {
      throw Object.assign(new Error(`This member's run cycles changed (now ${before}). Reload and try again.`), { statusCode: 409 });
    }
    const after = before + change;
    if (after < 0) throw new ValidationError(`The member only has ${before} run cycles, so ${-change} cannot be removed`);
    await conn.query('UPDATE users SET run_cycles = ? WHERE id = ?', [after, userId]);
    await conn.query(
      `INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, reason, note, actor_id, config_version_id)
       VALUES (?, 'admin_adjustment', ?, ?, ?, ?, ?, ?)`,
      [userId, change, after, why, memberNote, actor.id, versionId],
    );
    return { before, after };
  });

  await audit(ctx.db, {
    actorId: actor.id, ip, action: 'member.adjust_run_cycles',
    details: { userId, change, before: result.before, after: result.after, reason: why, note: memberNote },
  });
  return result;
}

/** What the member sees: no internal reason, no staff identity. */
export async function memberRunCycleHistory(db, userId, limit = 100) {
  const [rows] = await db.query(
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.note, e.created_at, r.membership_active AS run_member
       FROM run_cycle_entries e LEFT JOIN runs r ON r.id = e.run_id WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return rows;
}

/** What staff see: includes the internal reason and who made the change. */
export async function staffRunCycleHistory(db, userId, limit = 100) {
  const [rows] = await db.query(
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.reason, e.note, e.created_at,
            COALESCE(a.display_name, a.email) AS actor, r.source AS run_source, r.membership_active AS run_member
       FROM run_cycle_entries e LEFT JOIN users a ON a.id = e.actor_id LEFT JOIN runs r ON r.id = e.run_id
      WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return rows;
}

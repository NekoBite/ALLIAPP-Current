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
  }, { isolation: 'READ COMMITTED' });

  await audit(ctx.db, {
    actorId: actor.id, ip, action: 'member.adjust_run_cycles',
    details: { userId, change, before: result.before, after: result.after, reason: why, note: memberNote },
  });
  return result;
}

/** At most this many members in one bulk grant: one transaction, so it has to stay quick. */
export const MAX_BULK_MEMBERS = 10000;

/**
 * Gives the same number of run cycles to many members at once. Staff permission is checked by the route, which also
 * turns a search filter into `userIds` (see routes/admin.js).
 *
 *   userIds         the members chosen. Suspended accounts, staff and ids that do not exist are skipped, not refused.
 *   change          run cycles each member gets: a whole number from 1 to settings.maxRunCycleAdjustment (bulk only adds)
 *   reason          required, internal; note: optional, shown to every member in their history
 *   target          how they were chosen, for the record ({ by: 'selected' } or { by: 'filter', filter })
 *   idempotencyKey  required (the confirm dialog's key): the same key again returns the first result, giving nothing twice
 *   dryRun          only count who would get them; nothing is written
 *
 * All or nothing: one transaction, every member row locked in id order, one ordinary 'admin_adjustment' entry per member
 * (linked to the batch), one audit entry for the batch. Returns { batchId, change, members, skipped, repeated }.
 */
export async function bulkGiveRunCycles(ctx, actor, { userIds, change, reason, note, target, idempotencyKey, dryRun = false, ip }) {
  if (!Number.isInteger(change) || change < 1) throw new ValidationError('Enter a whole number of run cycles to give, e.g. 5');
  const why = clean(reason, 300, 'Reason');
  if (!why) throw new ValidationError('Give a reason for the change');
  const memberNote = clean(note, 200, 'Note to members') || null;
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) throw new ValidationError('Choose at least one member');
  if (ids.length > MAX_BULK_MEMBERS) throw new ValidationError(`One bulk grant can reach at most ${MAX_BULK_MEMBERS} members`);
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!dryRun && (!key || key.length > 64)) throw new ValidationError('Missing request key; reload the page and try again');

  const result = await withTx(ctx.db, async (conn) => {
    const { id: versionId, config } = await currentSettings(conn);
    if (change > config.maxRunCycleAdjustment) {
      throw new ValidationError(`One change can add at most ${config.maxRunCycleAdjustment} run cycles`);
    }
    if (!dryRun) {
      const [[done]] = await conn.query('SELECT id, `change`, members, skipped FROM run_cycle_batches WHERE idempotency_key = ?', [key]);
      if (done) return { batchId: Number(done.id), change: done.change, members: done.members, skipped: done.skipped, repeated: true };
    }
    // Locked in id order, so two bulk grants touching the same members wait for each other instead of deadlocking.
    const [eligible] = await conn.query(
      `SELECT id, run_cycles FROM users WHERE id IN (?) AND role = 'user' AND suspended_at IS NULL ORDER BY id ${dryRun ? '' : 'FOR UPDATE'}`,
      [ids],
    );
    const skipped = ids.length - eligible.length;
    if (dryRun) return { batchId: null, change, members: eligible.length, skipped, repeated: false };
    if (eligible.length === 0) throw new ValidationError('None of the chosen members can get run cycles (all suspended or staff)');

    const [b] = await conn.query(
      'INSERT INTO run_cycle_batches (idempotency_key, actor_id, `change`, reason, note, target, members, skipped) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [key, actor.id, change, why, memberNote, JSON.stringify(target ?? { by: 'selected' }), eligible.length, skipped],
    );
    const batchId = Number(b.insertId);
    await conn.query(`UPDATE users SET run_cycles = run_cycles + ? WHERE id IN (?)`, [change, eligible.map((u) => u.id)]);
    const rows = eligible.map((u) => [u.id, 'admin_adjustment', change, Number(u.run_cycles) + change, why, memberNote, actor.id, versionId, batchId]);
    for (let i = 0; i < rows.length; i += 1000) {
      await conn.query(
        `INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, reason, note, actor_id, config_version_id, batch_id) VALUES ?`,
        [rows.slice(i, i + 1000)],
      );
    }
    return { batchId, change, members: eligible.length, skipped, repeated: false };
  });

  if (!dryRun && !result.repeated) {
    await audit(ctx.db, {
      actorId: actor.id, ip, action: 'members.bulk_adjust_run_cycles',
      details: { batchId: result.batchId, change, members: result.members, skipped: result.skipped, reason: why, note: memberNote, target: target ?? { by: 'selected' } },
    });
  }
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
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.reason, e.note, e.created_at, e.batch_id,
            COALESCE(a.display_name, a.email) AS actor, r.source AS run_source, r.membership_active AS run_member
       FROM run_cycle_entries e LEFT JOIN users a ON a.id = e.actor_id LEFT JOIN runs r ON r.id = e.run_id
      WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return rows;
}

import { withTx } from '../db.js';
import { currentSettings, ValidationError } from './settings.js';
import { isActiveMember } from './users.js';

/**
 * Starting a run uses one run cycle. It works with or without a membership: a member with no membership can use the free
 * cycle they were given, as a test run. Anyone with a cycle left can run.
 *
 * Not money: no ledger entry, no commission, no revenue. Starting a run never changes who earns commission (that stays tied to an
 * active membership, see requireActiveMembership).
 *
 * What a run does after it starts (steps, GPS, rewards) is not defined yet; this only does the bookkeeping.
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/**
 * Starts a run for a member.
 *
 *   source           'app' (the mobile app) or 'web' (the test run button on the member site). A web test run is only for
 *                    accounts without an active membership, so a member cannot burn a paid cycle with nothing happening.
 *   idempotencyKey   optional. A repeated request with the same key returns the same run and uses no second cycle.
 *
 * Returns { runId, runCycles (left), membershipActive, test, repeated }.
 */
export async function startRun(ctx, userId, { source = 'app', idempotencyKey = null } = {}) {
  if (source !== 'app' && source !== 'web') throw new ValidationError('source must be "app" or "web"');
  const key = typeof idempotencyKey === 'string' && idempotencyKey && idempotencyKey.length <= 64 ? idempotencyKey : null;

  return withTx(ctx.db, async (conn) => {
    // The row lock makes simultaneous requests for one member take turns, so cycles can never go below zero.
    const [[u]] = await conn.query('SELECT id, run_cycles, membership_expires_at, suspended_at FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!u) throw refuse(404, 'Member not found');
    if (u.suspended_at) throw refuse(403, 'This account is suspended. Contact support.');

    if (key) {
      const [[dupe]] = await conn.query('SELECT id, membership_active FROM runs WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
      if (dupe) {
        return { runId: Number(dupe.id), runCycles: Number(u.run_cycles), membershipActive: !!dupe.membership_active, test: !dupe.membership_active, repeated: true };
      }
    }

    const { config } = await currentSettings(conn);
    const active = isActiveMember(u);
    if (source === 'web') {
      if (!config.webTestRun) throw refuse(403, 'Test runs are switched off right now.');
      if (active) throw refuse(403, 'Test runs are for accounts without a membership. Start your run in the app.');
    }
    const before = Number(u.run_cycles);
    if (before < 1) {
      throw refuse(402, active
        ? 'You have no run cycles left. Buy extra run cycles or renew your membership.'
        : `You have no run cycles left. Activate a membership to get ${config.runCyclesPerMembership} more.`);
    }

    const [r] = await conn.query('INSERT INTO runs (user_id, source, membership_active, idempotency_key) VALUES (?, ?, ?, ?)', [userId, source, active ? 1 : 0, key]);
    const runId = Number(r.insertId);
    const after = before - 1;
    await conn.query('UPDATE users SET run_cycles = ? WHERE id = ?', [after, userId]);
    await conn.query(
      "INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, run_id) VALUES (?, 'run', -1, ?, ?)",
      [userId, after, runId],
    );
    return { runId, runCycles: after, membershipActive: active, test: !active, repeated: false };
  });
}

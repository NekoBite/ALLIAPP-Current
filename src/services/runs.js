import { withTx } from '../db.js';
import { currentSettings, ValidationError } from './settings.js';
import { shoeTierOf } from './shoes.js';
import { isActiveMember } from './users.js';

/**
 * Runs and step rewards.
 *
 *   start       needs at least one run cycle but uses none. One run at a time: starting again settles the earlier run.
 *   checkpoint  the app reports the steps counted so far (every ~30 s). Nothing is paid yet; the steps are saved so that
 *               a run the app never finishes (closed tab, flat battery) is still paid when the next run starts.
 *   finish      pays the run, all at once: every `stepsPerReward` steps is one reward, which uses one run cycle and pays
 *               `starsPerReward` stars. Steps short of a whole reward are saved (users.step_carry) for the next run.
 *
 * The app stops the run by itself when the member cannot earn more: no run cycles left, or the tier's daily star limit
 * reached. Finish pays at most that much whatever the app says, and keeps at most one reward's worth of steps less one.
 *
 * When maxStepsPerMinute is set (not 0), steps are credited up to that many per minute the run really took on the
 * server, so a faked step count cannot pay more than a real run could. At 0 (the default) every counted step is paid. Running works with or without a membership; it is not money (no ledger entry,
 * no commission), and it never changes who earns commission.
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const MAX_STEPS = 10_000_000;
// A few seconds of grace on the step cap, for the time between the server starting the run and the phone counting.
const GRACE_SECONDS = 10;

const tierOf = (config, tier) => config.shoeTiers[tier] ?? config.shoeTiers.leather;

function cleanSteps(v) {
  if (v === undefined || v === null) return null;
  if (!Number.isInteger(v) || v < 0 || v > MAX_STEPS) throw new ValidationError('steps must be a whole number of steps counted so far');
  return v;
}

/** Stars paid by runs today (UTC). */
async function starsToday(conn, userId) {
  const [[r]] = await conn.query(
    "SELECT COALESCE(SUM(amount), 0) AS n FROM star_entries WHERE user_id = ? AND kind = 'run' AND created_at >= UTC_DATE()",
    [userId],
  );
  return Number(r.n);
}

/**
 * What a run would pay now. `credited` steps on top of the steps carried in, at most `cycles` rewards, and at most what
 * the daily star limit leaves. Pure: used for checkpoints (nothing written) and for finishing.
 */
export function rewardFor({ carryStart, credited, stepsPerReward, starsPerReward, cycles, dailyStarLimit, starsToday: today }) {
  const pool = carryStart + credited;
  const earned = Math.floor(pool / stepsPerReward);
  const byDaily = dailyStarLimit > 0 ? Math.floor(Math.max(0, dailyStarLimit - today) / starsPerReward) : Infinity;
  const room = Math.min(cycles, byDaily);
  const rewards = Math.min(earned, room);
  return {
    rewards,
    stars: rewards * starsPerReward,
    carry: Math.min(pool - rewards * stepsPerReward, stepsPerReward - 1),
    // No further reward can be paid in this run: the app should stop it.
    limitReached: earned >= room,
    limit: earned >= room ? (cycles <= byDaily ? 'out_of_cycles' : 'daily_limit') : null,
    stepsToNext: stepsPerReward - (pool % stepsPerReward),
  };
}

/** Steps the run may be credited: what the device counted, never less than before, capped by the time it took if set. */
function creditFor(run, reported, config) {
  const steps = Math.max(Number(run.steps), reported ?? 0);
  if (!config.maxStepsPerMinute) return { steps, credited: Math.max(Number(run.steps_credited), steps) };
  const cap = Math.floor(((Number(run.elapsed) + GRACE_SECONDS) * config.maxStepsPerMinute) / 60);
  return { steps, credited: Math.max(Number(run.steps_credited), Math.min(steps, cap)) };
}

const RUN_COLUMNS = `id, user_id, status, shoe_tier, steps_per_reward, stars_per_reward, steps, steps_credited, carry_start,
  carry_end, cycles_used, stars_earned, end_reason, created_at, ended_at, membership_active,
  TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP()) AS elapsed`;

/** Pays a run and closes it. `conn` holds the member's row lock. Returns the run's result. */
async function settle(conn, { user, run, config, reported, reason }) {
  const { steps, credited } = creditFor(run, reported, config);
  const tier = tierOf(config, run.shoe_tier);
  const today = await starsToday(conn, user.id);
  const cyclesBefore = Number(user.run_cycles);
  const r = rewardFor({
    carryStart: Number(run.carry_start), credited, stepsPerReward: Number(run.steps_per_reward), starsPerReward: Number(run.stars_per_reward),
    cycles: cyclesBefore, dailyStarLimit: tier.dailyStarLimit, starsToday: today,
  });
  const cyclesAfter = cyclesBefore - r.rewards;
  const starsAfter = Number(user.stars) + r.stars;
  let endReason = reason;
  if (reason === 'stopped' && r.limitReached) endReason = r.limit;

  await conn.query(
    `UPDATE runs SET status = 'finished', steps = ?, steps_credited = ?, carry_end = ?, cycles_used = ?, stars_earned = ?,
            end_reason = ?, ended_at = UTC_TIMESTAMP() WHERE id = ?`,
    [steps, credited, r.carry, r.rewards, r.stars, endReason, run.id],
  );
  await conn.query('UPDATE users SET run_cycles = ?, stars = ?, step_carry = ? WHERE id = ?', [cyclesAfter, starsAfter, r.carry, user.id]);
  if (r.rewards > 0) {
    await conn.query(
      "INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, run_id) VALUES (?, 'reward', ?, ?, ?)",
      [user.id, -r.rewards, cyclesAfter, run.id],
    );
    await conn.query(
      "INSERT INTO star_entries (user_id, kind, amount, balance_after, run_id) VALUES (?, 'run', ?, ?, ?)",
      [user.id, r.stars, starsAfter, run.id],
    );
  }
  // The caller's user row now matches the database, for anything else it does under the same lock.
  Object.assign(user, { run_cycles: cyclesAfter, stars: starsAfter, step_carry: r.carry });
  return {
    runId: Number(run.id),
    steps,
    stepsCredited: credited,
    carryStart: Number(run.carry_start),
    rewards: r.rewards,
    stars: r.stars,
    carry: r.carry,
    stepsPerReward: Number(run.steps_per_reward),
    runCycles: cyclesAfter,
    totalStars: starsAfter,
    endReason,
    seconds: Number(run.elapsed),
  };
}

/** The run's result, for a finish that is repeated after the run was already paid. */
async function resultOf(conn, run, user) {
  return {
    runId: Number(run.id),
    steps: Number(run.steps),
    stepsCredited: Number(run.steps_credited),
    carryStart: Number(run.carry_start),
    rewards: Number(run.cycles_used),
    stars: Number(run.stars_earned),
    carry: Number(run.carry_end ?? 0),
    stepsPerReward: Number(run.steps_per_reward ?? 0),
    runCycles: Number(user.run_cycles),
    totalStars: Number(user.stars),
    endReason: run.end_reason,
    seconds: run.ended_at ? Math.max(0, Math.round((new Date(run.ended_at) - new Date(run.created_at)) / 1000)) : Number(run.elapsed),
    repeated: true,
  };
}

async function lockUser(conn, userId) {
  const [[u]] = await conn.query(
    'SELECT id, run_cycles, stars, shoe_tier, step_carry, membership_expires_at, suspended_at FROM users WHERE id = ? FOR UPDATE',
    [userId],
  );
  if (!u) throw refuse(404, 'Member not found');
  return u;
}

/** What the app needs to show the run live and to know when to stop it. */
function liveState({ run, user, config, today, credited }) {
  const tier = tierOf(config, run.shoe_tier);
  const cycles = Number(user.run_cycles);
  const r = rewardFor({
    carryStart: Number(run.carry_start), credited, stepsPerReward: Number(run.steps_per_reward), starsPerReward: Number(run.stars_per_reward),
    cycles, dailyStarLimit: tier.dailyStarLimit, starsToday: today,
  });
  return {
    runId: Number(run.id),
    tier: run.shoe_tier,
    stepsPerReward: Number(run.steps_per_reward),
    starsPerReward: Number(run.stars_per_reward),
    carryStart: Number(run.carry_start),
    runCycles: cycles,
    dailyStarsLeft: tier.dailyStarLimit > 0 ? Math.max(0, tier.dailyStarLimit - today) : null,
    stepsCredited: credited,
    starsPending: r.stars,
    stepsToNext: r.stepsToNext,
    limitReached: r.limitReached,
    limit: r.limit,
  };
}

/**
 * Starts a run for a member.
 *
 *   source           'app' or 'web' (the test run button on the old member page, for accounts without a membership).
 *   idempotencyKey   optional. A repeated request with the same key returns the same run.
 *
 * An earlier run that is still open is paid first (its last saved steps) and returned as `previous`.
 * Returns the live state of the new run (see liveState) plus { status, membershipActive, test, repeated, previous }.
 */
export async function startRun(ctx, userId, { source = 'app', idempotencyKey = null } = {}) {
  if (source !== 'app' && source !== 'web') throw new ValidationError('source must be "app" or "web"');
  const key = typeof idempotencyKey === 'string' && idempotencyKey && idempotencyKey.length <= 64 ? idempotencyKey : null;

  // One run at a time: an earlier open run is paid first, with the steps it last saved. In its own transaction, so a
  // start that is then refused (no run cycles left, say) still leaves that run paid.
  const previous = await withTx(ctx.db, async (conn) => {
    const u = await lockUser(conn, userId);
    if (key) {
      const [[dupe]] = await conn.query('SELECT id FROM runs WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
      if (dupe) return null; // a retried start: the run it started is the one to return, not to pay
    }
    const { config } = await currentSettings(conn);
    const [open] = await conn.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE user_id = ? AND status = 'active' ORDER BY id`, [userId]);
    let last = null;
    for (const run of open) last = await settle(conn, { user: u, run, config, reported: null, reason: 'replaced' });
    return last;
  });

  return withTx(ctx.db, async (conn) => {
    // The row lock makes simultaneous requests for one member take turns.
    const u = await lockUser(conn, userId);
    if (u.suspended_at) throw refuse(403, 'This account is suspended. Contact support.');
    const { config } = await currentSettings(conn);

    if (key) {
      const [[dupe]] = await conn.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE user_id = ? AND idempotency_key = ?`, [userId, key]);
      if (dupe) {
        const today = await starsToday(conn, userId);
        return {
          ...liveState({ run: dupe, user: u, config, today, credited: Number(dupe.steps_credited) }),
          status: dupe.status, membershipActive: !!dupe.membership_active, test: !dupe.membership_active, repeated: true, previous: null,
        };
      }
    }

    const active = isActiveMember(u);
    if (source === 'web') {
      if (!config.webTestRun) throw refuse(403, 'Test runs are switched off right now.');
      if (active) throw refuse(403, 'Test runs are for accounts without a membership. Start your run in the app.');
    }
    // The tier now (membership and referrals, src/services/shoes.js). The run keeps it until it ends.
    const { tier: shoeTier } = await shoeTierOf(conn, u, config);
    const tier = tierOf(config, shoeTier);
    if (!tier.active) throw refuse(403, 'Runs with your shoe are paused right now. Please check back soon.');
    if (Number(u.run_cycles) < 1) {
      throw refuse(402, active
        ? 'You have no run cycles left. Buy extra run cycles or renew your membership.'
        : 'You have no run cycles left. Activate a membership to get more.');
    }
    const today = await starsToday(conn, userId);
    if (tier.dailyStarLimit > 0 && today + tier.starsPerReward > tier.dailyStarLimit) {
      throw refuse(403, `You have earned today's ${tier.dailyStarLimit} stars. Run again tomorrow.`);
    }

    const carry = Math.min(Number(u.step_carry), tier.stepsPerReward - 1);
    const [r] = await conn.query(
      `INSERT INTO runs (user_id, source, membership_active, status, shoe_tier, steps_per_reward, stars_per_reward, carry_start, idempotency_key)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      [userId, source, active ? 1 : 0, shoeTier, tier.stepsPerReward, tier.starsPerReward, carry, key],
    );
    const [[run]] = await conn.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`, [r.insertId]);
    return {
      ...liveState({ run, user: u, config, today, credited: 0 }),
      status: 'active', membershipActive: active, test: !active, repeated: false, previous,
    };
  });
}

async function lockRun(conn, userId, runId) {
  if (!Number.isInteger(runId) || runId < 1) throw refuse(404, 'Run not found');
  const [[run]] = await conn.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ? AND user_id = ? FOR UPDATE`, [runId, userId]);
  if (!run) throw refuse(404, 'Run not found');
  return run;
}

/** Saves the steps counted so far. Pays nothing. Returns the live state, with `finished` when the run is already paid. */
export async function checkpointRun(ctx, userId, runId, { steps } = {}) {
  const reported = cleanSteps(steps);
  if (reported === null) throw new ValidationError('steps is required');
  return withTx(ctx.db, async (conn) => {
    const u = await lockUser(conn, userId);
    const run = await lockRun(conn, userId, runId);
    if (run.status !== 'active') return { ...(await resultOf(conn, run, u)), finished: true };
    const { config } = await currentSettings(conn);
    const credit = creditFor(run, reported, config);
    await conn.query('UPDATE runs SET steps = ?, steps_credited = ?, last_checkpoint_at = UTC_TIMESTAMP() WHERE id = ?', [credit.steps, credit.credited, run.id]);
    const today = await starsToday(conn, userId);
    return { ...liveState({ run, user: u, config, today, credited: credit.credited }), steps: credit.steps, finished: false };
  });
}

/** Stops the run and pays it. A repeated finish returns the same result and pays nothing more. */
export async function finishRun(ctx, userId, runId, { steps } = {}) {
  const reported = cleanSteps(steps);
  return withTx(ctx.db, async (conn) => {
    const u = await lockUser(conn, userId);
    const run = await lockRun(conn, userId, runId);
    if (run.status !== 'active') return resultOf(conn, run, u);
    const { config } = await currentSettings(conn);
    return { ...(await settle(conn, { user: u, run, config, reported, reason: 'stopped' })), repeated: false };
  });
}

/** The member's open run, if any, for the app to pick up again. */
export async function activeRun(db, userId) {
  const [[run]] = await db.query(
    `SELECT id, steps, steps_credited, created_at FROM runs WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1`,
    [userId],
  );
  return run ? { runId: Number(run.id), steps: Number(run.steps), stepsCredited: Number(run.steps_credited), startedAt: run.created_at } : null;
}

/** Stars the member has earned from runs today (UTC), for the daily limit. */
export async function starsEarnedToday(db, userId) {
  return starsToday(db, userId);
}

import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, levelAmount, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { isActiveMember } from './users.js';
import { notify } from './notify.js';

const usd = (v) => Number(fromUnits(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });
const who = (u) => (u.username ? `@${u.username}` : 'A member of your team');

/** Returns the earlier purchase for this idempotency key, if any. */
async function findDuplicate(conn, userId, idempotencyKey) {
  if (!idempotencyKey) return null;
  const [rows] = await conn.query('SELECT id FROM purchases WHERE user_id = ? AND idempotency_key = ?', [userId, idempotencyKey]);
  return rows[0] ? { purchaseId: rows[0].id, duplicate: true } : null;
}

async function insertPurchase(conn, { userId, kind, quantity, runCycles, price, settingsId, idempotencyKey }) {
  try {
    const [res] = await conn.query(
      `INSERT INTO purchases (user_id, kind, quantity, run_cycles_granted, price, commission_total, config_version_id, idempotency_key)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [userId, kind, quantity, runCycles, fromUnits(price), settingsId, idempotencyKey],
    );
    return Number(res.insertId);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw Object.assign(new Error('Duplicate request'), { statusCode: 409 });
    throw err;
  }
}

/**
 * Pays commission up the sponsor chain for one purchase, one generation at a time.
 * A sponsor whose membership has lapsed is skipped when requireActiveMembership is on. Their share is not paid to them:
 *  - with rollupCommission off it stays with the platform (no "compression");
 *  - with rollupCommission on it rolls up to the nearest upline above them who is an active member, who is paid it on
 *    top of their own generation's share (the row keeps the share's own generation and says whose it was). If nobody
 *    above is active, the platform keeps it. The total paid never goes above what the levels allow, so it stays under
 *    the price.
 * With percentOnly, fixed-USDT levels are skipped (used for small extra-run purchases).
 */
async function payCommissions(conn, { buyer, purchaseId, price, cfg, now, percentOnly = false, what = 'a membership' }) {
  const paid = [];
  let total = 0n;
  const rollup = !!cfg.rollupCommission && !!cfg.requireActiveMembership;
  // Shares of lapsed sponsors, waiting for an active upline: { generation, level, amount, from }.
  let pending = [];

  const credit = async (sponsor, { generation, level, amount, from = null }) => {
    const ledgerId = await post(conn, { userId: sponsor.id, amount, kind: 'commission', refType: 'purchase', refId: purchaseId });
    await conn.query(
      'INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [purchaseId, sponsor.id, generation, fromUnits(amount), `${level.type}:${level.value}`, from ? from.id : null, ledgerId],
    );
    total += amount;
    paid.push({
      generation, userId: sponsor.id, username: sponsor.username, amount: fromUnits(amount),
      ...(from ? { rolledUpFrom: from.username ?? null } : {}),
    });
    // Commission on memberships is emailed too; on extra runs (small, frequent) it is only in the app.
    await notify(conn, sponsor.id, {
      kind: 'commission', title: `You earned ${usd(amount)} USDT`,
      body: from
        ? `${who(buyer)} bought ${what}. The Gen ${generation} commission of ${usd(amount)} USDT passed up to you because ${who(from)} is not an active member. It is in your balance.`
        : `${who(buyer)} (Gen ${generation} in your team) bought ${what}. ${usd(amount)} USDT commission is in your balance.`,
      link: '/referrals/run', cta: 'See your team', email: !percentOnly,
    });
  };

  /** An active upline collects the shares waiting for one. */
  const collect = async (sponsor) => {
    for (const share of pending) await credit(sponsor, share);
    pending = [];
  };

  let sponsorId = buyer.sponsor_id;
  const seen = new Set();
  for (let i = 0; sponsorId && !seen.has(sponsorId); i++) {
    const generation = i + 1;
    const withinLevels = i < cfg.commissionLevels.length;
    // Past the last generation the walk only goes on to hand a waiting share to the next active upline.
    if (!withinLevels && !(rollup && pending.length)) break;
    seen.add(sponsorId);
    const [[sponsor]] = await conn.query('SELECT * FROM users WHERE id = ?', [sponsorId]);
    if (!sponsor) break;
    const eligible = !cfg.requireActiveMembership || isActiveMember(sponsor, now);
    const level = withinLevels ? cfg.commissionLevels[i] : null;
    const amount = level && !(percentOnly && level.type !== 'percent') ? levelAmount(level, price) : 0n;

    if (eligible) {
      // Their own generation's share, then whatever rolled up to them.
      if (amount > 0n) await credit(sponsor, { generation, level, amount });
      if (pending.length) await collect(sponsor);
    } else if (amount > 0n) {
      if (rollup) pending.push({ generation, level, amount, from: sponsor });
      // Their membership has lapsed. Tell them, once per purchase, so they can renew.
      await notify(conn, sponsor.id, {
        kind: 'missed_commission', title: `You missed ${usd(amount)} USDT`,
        body: `${who(buyer)} (Gen ${generation} in your team) bought ${what}, but your membership is not active, so the ${usd(amount)} USDT commission was not paid to you${rollup ? ' and passed up to your sponsor' : ''}. Renew your membership to earn from your team again.`,
        link: '/account/balance', cta: 'Renew membership', email: !percentOnly,
      });
    }
    sponsorId = sponsor.sponsor_id;
  }
  // Belt and braces: settings validation already forbids this.
  if (total > price) throw new Error('Commission total exceeds price');
  await conn.query('UPDATE purchases SET commission_total = ? WHERE id = ?', [fromUnits(total), purchaseId]);
  return paid;
}

/**
 * Buys one membership from the user's balance and pays commissions, all in one transaction:
 * either everything happens or nothing does. Membership time stacks (a renewal extends from the
 * current expiry); run cycles are added and never expire.
 */
export async function buyMembership(db, { userId, idempotencyKey = null, now = new Date() }) {
  return withTx(db, async (conn) => {
    const dupe = await findDuplicate(conn, userId, idempotencyKey);
    if (dupe) return dupe;

    const [[buyer]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!buyer) throw Object.assign(new Error('User not found'), { statusCode: 404 });

    const settings = await currentSettings(conn);
    const cfg = settings.config;
    const price = toUnits(cfg.membershipPrice);
    // Run cycles come from the member's shoe tier (Quests & Rewards in the back office).
    const runCycles = (cfg.shoeTiers[buyer.shoe_tier] ?? cfg.shoeTiers.leather).runsPerRenewal;
    const purchaseId = await insertPurchase(conn, {
      userId, kind: 'membership', quantity: 1, runCycles, price, settingsId: settings.id, idempotencyKey,
    });
    await post(conn, { userId, amount: -price, kind: 'membership_purchase', refType: 'purchase', refId: purchaseId });

    const base = buyer.membership_expires_at && new Date(buyer.membership_expires_at) > now
      ? new Date(buyer.membership_expires_at) : now;
    const expires = new Date(base.getTime() + cfg.membershipDays * 86_400_000);
    await conn.query(
      'UPDATE users SET membership_expires_at = ?, run_cycles = run_cycles + ? WHERE id = ?',
      [expires, runCycles, userId],
    );

    const commissions = await payCommissions(conn, { buyer, purchaseId, price, cfg, now });
    const until = expires.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    await notify(conn, userId, {
      kind: 'membership', title: `Membership active until ${until}`,
      body: `You paid ${usd(price)} USDT for an ALLI Run membership. It is active until ${until}, and ${runCycles} run cycle${runCycles === 1 ? ' was' : 's were'} added.`,
      link: '/run', cta: 'Start a run',
    });
    return {
      purchaseId,
      price: fromUnits(price),
      membershipExpiresAt: expires.toISOString(),
      runCyclesAdded: runCycles,
      commissions,
    };
  });
}

/** Extra run cycles bought this calendar month (UTC). */
export async function extraRunsThisMonth(db, userId, now = new Date()) {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [[r]] = await db.query(
    "SELECT COALESCE(SUM(quantity), 0) AS n FROM purchases WHERE user_id = ? AND kind = 'extra_runs' AND created_at >= ?",
    [userId, monthStart],
  );
  return Number(r.n);
}

/**
 * Buys `quantity` extra run cycles on top of an active membership. Run cycles never expire.
 * Pays the percent commission levels when extraRunCommission is on.
 */
export async function buyExtraRuns(db, { userId, quantity, idempotencyKey = null, now = new Date() }) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10000) throw new ValidationError('Choose how many run cycles to buy (a whole number)');

  return withTx(db, async (conn) => {
    const dupe = await findDuplicate(conn, userId, idempotencyKey);
    if (dupe) return dupe;

    const [[buyer]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!buyer) throw Object.assign(new Error('User not found'), { statusCode: 404 });

    const settings = await currentSettings(conn);
    const cfg = settings.config;
    const unit = toUnits(cfg.extraRunPrice);
    if (unit === 0n) throw new ValidationError('Extra run cycles are not on sale at the moment');
    if (!isActiveMember(buyer, now)) throw new ValidationError('You need an active membership to buy extra run cycles');
    if (cfg.extraRunMaxPerMonth > 0) {
      // The buyer row is locked above, so two simultaneous purchases can't both pass this check.
      const used = await extraRunsThisMonth(conn, userId, now);
      if (used + qty > cfg.extraRunMaxPerMonth) {
        throw new ValidationError(`You can buy up to ${cfg.extraRunMaxPerMonth} extra run cycles a month (${Math.max(0, cfg.extraRunMaxPerMonth - used)} left this month)`);
      }
    }

    const price = unit * BigInt(qty);
    const purchaseId = await insertPurchase(conn, {
      userId, kind: 'extra_runs', quantity: qty, runCycles: qty, price, settingsId: settings.id, idempotencyKey,
    });
    await post(conn, { userId, amount: -price, kind: 'extra_runs_purchase', refType: 'purchase', refId: purchaseId });
    await conn.query('UPDATE users SET run_cycles = run_cycles + ? WHERE id = ?', [qty, userId]);

    const commissions = cfg.extraRunCommission
      ? await payCommissions(conn, { buyer, purchaseId, price, cfg, now, percentOnly: true, what: `${qty} extra run${qty === 1 ? '' : 's'}` })
      : [];
    return { purchaseId, price: fromUnits(price), runCyclesAdded: qty, commissions };
  });
}

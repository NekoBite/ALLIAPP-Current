import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, levelAmount, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { isActiveMember } from './users.js';
import { shoeTierOf } from './shoes.js';
import { notify } from './notify.js';
import { payStakers, lockPools } from './gardenPool.js';

const usd = (v) => Number(fromUnits(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });
const commissionSum = (paid) => paid.reduce((t, c) => t + toUnits(c.amount), 0n);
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
 * Pays commission up the sponsor chain for one purchase.
 * A sponsor whose membership has lapsed is skipped when requireActiveMembership is on. Their share is not paid to them:
 *  - with rollupCommission off it stays with the platform: every other upline is still paid at their own position's rate;
 *  - with rollupCommission on the next active upline takes their place ("compression"): the first active upline is paid the
 *    Gen 1 rate, the next the Gen 2 rate, and so on, until every level has been paid or the chain runs out. So a lapsed Gen 1
 *    does not cost the team a level, and nobody is paid twice: the total is never more than the levels add up to, which
 *    stays under the price.
 * With percentOnly, fixed-USDT levels are skipped (used for small extra-run purchases).
 */
async function payCommissions(conn, { buyer, purchaseId, price, cfg, now, percentOnly = false, what = 'a membership' }) {
  const paid = [];
  let total = 0n;
  const levels = cfg.commissionLevels;
  const compress = !!cfg.rollupCommission && !!cfg.requireActiveMembership;
  let levelIndex = 0; // the next level to pay when compressing
  let firstLapsed = null; // the lowest sponsor skipped so far: payees above them moved up

  const credit = async (sponsor, { generation, level, amount, position }) => {
    const from = compress ? firstLapsed : null;
    const ledgerId = await post(conn, { userId: sponsor.id, amount, kind: 'commission', refType: 'purchase', refId: purchaseId });
    await conn.query(
      'INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [purchaseId, sponsor.id, generation, fromUnits(amount), `${level.type}:${level.value}`, from ? from.id : null, ledgerId],
    );
    total += amount;
    paid.push({
      generation, userId: sponsor.id, username: sponsor.username, amount: fromUnits(amount),
      ...(from ? { movedUpFor: from.username ?? null } : {}),
    });
    // Commission on memberships is emailed too; on extra runs (small, frequent) it is only in the app.
    await notify(conn, sponsor.id, {
      kind: 'commission', title: `You earned ${usd(amount)} USDT`,
      body: from
        ? `${who(buyer)} (Gen ${position} in your team) bought ${what}. A sponsor between you and them (${who(from)}) is not an active member, so you moved up and are paid the Gen ${generation} commission: ${usd(amount)} USDT is in your balance.`
        : `${who(buyer)} (Gen ${generation} in your team) bought ${what}. ${usd(amount)} USDT commission is in your balance.`,
      link: '/referrals/run', cta: 'See your team', email: !percentOnly,
    });
  };

  let sponsorId = buyer.sponsor_id;
  const seen = new Set();
  for (let position = 1; sponsorId && !seen.has(sponsorId); position++) {
    if (compress ? levelIndex >= levels.length : position > levels.length) break;
    seen.add(sponsorId);
    const [[sponsor]] = await conn.query('SELECT * FROM users WHERE id = ?', [sponsorId]);
    if (!sponsor) break;
    const eligible = !cfg.requireActiveMembership || isActiveMember(sponsor, now);
    const priceOf = (level) => (percentOnly && level.type !== 'percent' ? 0n : levelAmount(level, price));

    if (eligible) {
      const idx = compress ? levelIndex : position - 1;
      const level = levels[idx];
      const amount = priceOf(level);
      if (amount > 0n) await credit(sponsor, { generation: idx + 1, level, amount, position });
      levelIndex++;
    } else {
      firstLapsed ??= sponsor;
      // What they would have earned at their own position. Tell them, once per purchase, so they can renew.
      const missed = position <= levels.length ? priceOf(levels[position - 1]) : 0n;
      if (missed > 0n) {
        await notify(conn, sponsor.id, {
          kind: 'missed_commission', title: `You missed ${usd(missed)} USDT`,
          body: `${who(buyer)} (Gen ${position} in your team) bought ${what}, but your membership is not active, so the ${usd(missed)} USDT commission was not paid to you${compress ? ' and moved up to the next active sponsor' : ''}. Renew your membership to earn from your team again.`,
          link: '/account/balance', cta: 'Renew membership', email: !percentOnly,
        });
      }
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

    // The Garden's pools and stakers first, before the buyer and any balance: see lockPools in gardenPool.js.
    await lockPools(conn);
    const [[buyer]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!buyer) throw Object.assign(new Error('User not found'), { statusCode: 404 });

    const settings = await currentSettings(conn);
    const cfg = settings.config;
    const price = toUnits(cfg.membershipPrice);
    // Run cycles come from the tier a membership gives (Quests & Rewards in the back office): Silver at least, so a new
    // member gets the 30 run cycles, and Gold, or a higher shoe set by staff, gets that tier's.
    const { tier: earned } = await shoeTierOf(conn, buyer, cfg, { now, membershipActive: true });
    const runCycles = (cfg.shoeTiers[earned] ?? cfg.shoeTiers.silver).runsPerRenewal;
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
    await payStakers(conn, { purchaseId, price, commissionPaid: commissionSum(commissions), cfg, settingsId: settings.id });
    const until = expires.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    await notify(conn, userId, {
      kind: 'membership', title: `Membership active until ${until}`,
      body: `You paid ${usd(price)} USDT for an ALLI APP membership. It is active until ${until}, and ${runCycles} run cycle${runCycles === 1 ? ' was' : 's were'} added.`,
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

    // The Garden's pools and stakers first, before the buyer and any balance: see lockPools in gardenPool.js.
    await lockPools(conn);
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
    await payStakers(conn, { purchaseId, price, commissionPaid: commissionSum(commissions), cfg, settingsId: settings.id });
    return { purchaseId, price: fromUnits(price), runCyclesAdded: qty, commissions };
  });
}

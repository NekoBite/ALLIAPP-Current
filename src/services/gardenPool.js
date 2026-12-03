import { toUnits, fromUnits } from '../lib/money.js';
import { GARDEN_POOLS, gardenPoolsOf } from './settings.js';

/**
 * The Garden's money layer: five pools, paid at every sale (docs/garden-design.md, "Five pools").
 *
 * Each sale gives each pool `pctOfSale` % of its price. A pool is shared by seed: every seed gets `pool money ÷ capSeeds`,
 * so a staker with N seeds gets N ÷ capSeeds of it (10 seeds of a 1,000-seed pool: 1%), and the seeds nobody holds leave
 * their part with the platform. The stakers' part goes straight into their USDT balances, in the sale's own transaction,
 * with a ledger row each: set-based SQL, two statements per pool however many stakers there are.
 */

export const ONE = 10n ** 18n;
/** Pools paid as a plain dividend, reported on a dashboard rather than grown as fruit. */
export const NO_FRUIT = Object.freeze(['owner']);
export { GARDEN_POOLS };

/**
 * The lock order for everything the Garden touches: the pool rows first, then member rows, then balances. A sale locks
 * every pool, then every staker's member row (shared: crediting them writes ledger and notification rows that point at
 * it), and only then its buyer and any balance. Anything that stakes or takes out locks its pool before the member. So a
 * sale crediting a staker never waits on someone who is waiting on the sale.
 */
export async function lockPools(conn) {
  const [rows] = await conn.query('SELECT * FROM garden_pools ORDER BY pool FOR UPDATE');
  await conn.query(
    `SELECT u.id FROM users u JOIN (SELECT DISTINCT user_id FROM garden_stakes WHERE status = 'active') s ON s.user_id = u.id
      ORDER BY u.id LOCK IN SHARE MODE`,
  );
  return Object.fromEntries(rows.map((r) => [r.pool, r]));
}

export async function lockPool(conn, pool) {
  const [[row]] = await conn.query('SELECT * FROM garden_pools WHERE pool = ? FOR UPDATE', [pool]);
  return row;
}

/** What a sale of `price` gives each pool, buyback and team, before anyone is paid. */
export function saleSplit(cfg, price, commissionPaid = 0n) {
  const pools = gardenPoolsOf(cfg);
  let left = price - commissionPaid;
  if (left < 0n) left = 0n;
  const share = (pct) => {
    const want = (price * toUnits(pct)) / (100n * ONE);
    const got = want < left ? want : left; // never more than the sale has left after commission
    left -= got;
    return got;
  };
  const out = { pools: {}, buyback: 0n, team: 0n };
  for (const key of GARDEN_POOLS) {
    const p = pools[key];
    const amount = share(p.pctOfSale);
    const capSeeds = BigInt(p.capSeeds);
    out.pools[key] = { amount, perSeed: amount / capSeeds, capSeeds };
  }
  out.buyback = share(cfg.gardenBuybackPct ?? '0');
  out.team = share(cfg.gardenTeamPct ?? '0');
  return out;
}

/**
 * Pays one sale to the stakers of every pool, inside the sale's transaction (a failed sale pays nothing). Call it after
 * the referral commission, with what that actually paid. Off while `gardenEnabled` is off.
 */
export async function payStakers(conn, { purchaseId, price, commissionPaid, cfg, settingsId }) {
  if (!cfg.gardenEnabled) return [];
  const split = saleSplit(cfg, price, commissionPaid);
  const [rows] = await conn.query('SELECT * FROM garden_pools');
  const pools = Object.fromEntries(rows.map((r) => [r.pool, r])); // locked by lockPools at the start of the sale
  const booked = [];
  for (const key of GARDEN_POOLS) {
    const { amount, perSeed } = split.pools[key];
    if (amount <= 0n) continue;
    const seeds = BigInt(pools[key].seeds_staked);
    const paid = perSeed * seeds;
    const kept = amount - paid;
    // The inflow first: every staker's ledger row points at it (ref_type 'garden_inflow'), which is how a member's
    // dividends are reported per pool.
    const [inf] = await conn.query(
      'INSERT INTO garden_inflows (pool, purchase_id, profit, rain, per_seed, seeds, paid, kept, settings_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [key, purchaseId, fromUnits(price - commissionPaid), fromUnits(amount), fromUnits(perSeed), seeds.toString(), fromUnits(paid), fromUnits(kept), settingsId],
    );
    const inflowId = Number(inf.insertId);
    if (paid > 0n) {
      const per = fromUnits(perSeed);
      // The owner's pool is a dividend, reported on its own dashboard: no fruit, no pick-up, no "fruit is ready" - unless
      // the owner's pool is shown as the Diamond tree (gardenOwnerView 'tree'), which collects diamonds like any tree.
      const fruit = !(NO_FRUIT.includes(key) && cfg.gardenOwnerView !== 'tree');
      if (fruit) {
        // A member with no fruit waiting anywhere hears about this sale; one with fruit already waiting has been told.
        await conn.query(
          `INSERT INTO notifications (user_id, kind, title, body, link)
           SELECT DISTINCT s.user_id, 'garden', 'Your fruit is ready', 'Your trees shared in a sale. Open your Garden to pick up your fruit.', '/garden'
             FROM garden_stakes s
            WHERE s.tree = ? AND s.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM garden_stakes o WHERE o.user_id = s.user_id AND o.unpicked > 0)`,
          [key],
        );
      }
      await conn.query(
        `INSERT INTO ledger_entries (user_id, amount, kind, ref_type, ref_id)
         SELECT user_id, SUM(trees) * CAST(? AS DECIMAL(38,18)), 'garden_reward', 'garden_inflow', ?
           FROM garden_stakes WHERE tree = ? AND status = 'active' GROUP BY user_id`,
        [per, inflowId, key],
      );
      await conn.query(
        `UPDATE balances b JOIN (SELECT user_id, SUM(trees) AS seeds FROM garden_stakes WHERE tree = ? AND status = 'active' GROUP BY user_id) g
            ON g.user_id = b.user_id
            SET b.available = b.available + g.seeds * CAST(? AS DECIMAL(38,18))`,
        [key, per],
      );
      await conn.query(
        fruit
          ? `UPDATE garden_stakes SET unpicked = unpicked + trees * CAST(? AS DECIMAL(38,18)), unpicked_sales = unpicked_sales + 1,
                    earned_total = earned_total + trees * CAST(? AS DECIMAL(38,18)) WHERE tree = ? AND status = 'active'`
          : `UPDATE garden_stakes SET earned_total = earned_total + trees * CAST(? AS DECIMAL(38,18)) WHERE tree = ? AND status = 'active'`,
        fruit ? [per, per, key] : [per, key],
      );
    }
    await conn.query(
      `UPDATE garden_pools SET rain_total = rain_total + CAST(? AS DECIMAL(38,18)), paid_total = paid_total + CAST(? AS DECIMAL(38,18)),
              kept_total = kept_total + CAST(? AS DECIMAL(38,18)) WHERE pool = ?`,
      [fromUnits(amount), fromUnits(paid), fromUnits(kept), key],
    );
    booked.push({ pool: key, amount: fromUnits(amount), paid: fromUnits(paid), kept: fromUnits(kept) });
  }
  for (const bucket of ['buyback', 'team']) {
    if (split[bucket] > 0n) {
      await conn.query('INSERT INTO garden_allocations (purchase_id, bucket, amount, settings_version) VALUES (?, ?, ?, ?)', [purchaseId, bucket, fromUnits(split[bucket]), settingsId]);
    }
  }
  return booked;
}

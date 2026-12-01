import { toUnits, fromUnits } from '../lib/money.js';

/**
 * The Garden's money layer: the pools, and the rain a Run sale books to them (docs/garden-design.md, section 3).
 *
 * Each pool keeps one running number, `acc_per_unit`: USDT of rain per USDT of tree value since the beginning, scaled by
 * ACC and floored. A sale adds `its rain ÷ the pool's total value` to it and writes one inflow row, however many trees
 * share the pool. A grove owns `value × (acc now − acc at its last pick)`, worked out when it is read. What the floors
 * leave behind is dust: it stays with the platform, and the conservation check counts it.
 */

export const ACC = 10n ** 36n;
export const ONE = 10n ** 18n;
export const POOLS = Object.freeze(['mango', 'cherry']);

/** The pool row, locked. Always lock the member first and the pool second. */
export async function lockPool(conn, pool) {
  const [[row]] = await conn.query('SELECT * FROM garden_pools WHERE pool = ? FOR UPDATE', [pool]);
  return row;
}

/** What a grove has earned and not yet picked, in base units (18 decimals), floored. */
export function owedUnits(stake, accNow) {
  const delta = BigInt(accNow) - BigInt(stake.acc_at_last_pick);
  if (delta <= 0n) return 0n;
  return (toUnits(stake.value) * delta) / ACC;
}

/** The rain a sale gives each pool, before any pool is checked for trees. */
export function rainSplit(cfg, price, commissionPaid) {
  const profit = price - commissionPaid;
  const share = toUnits(cfg.gardenShare);
  if (profit <= 0n || share === 0n) return { profit: 0n, rain: 0n, pools: { mango: 0n, cherry: 0n } };
  const rain = (profit * share) / (100n * ONE);
  return {
    profit,
    rain,
    pools: { mango: (rain * BigInt(cfg.gardenSplit.mango)) / 100n, cherry: (rain * BigInt(cfg.gardenSplit.cherry)) / 100n },
  };
}

/**
 * Books the rain of one Run sale to the pools, inside the sale's own transaction (so a failed sale books none).
 * `commissionPaid` is what the sale actually paid in referral commission: a lapsed sponsor's skipped share is profit.
 * A pool with no trees books nothing: its rain stays with the platform. Rain flows whatever the Garden's on/off switches
 * say, because those only close new plantings, not the trees already in the ground.
 */
export async function addRain(conn, { purchaseId, price, commissionPaid, cfg, settingsId }) {
  const { profit, pools } = rainSplit(cfg, price, commissionPaid);
  const booked = [];
  for (const pool of POOLS) {
    const poolRain = pools[pool];
    if (poolRain <= 0n) continue;
    const row = await lockPool(conn, pool);
    const total = toUnits(row.total_value);
    if (total <= 0n) continue;
    const increase = (poolRain * ACC) / total;
    if (increase <= 0n) continue;
    const acc = BigInt(row.acc_per_unit) + increase;
    await conn.query(
      'UPDATE garden_pools SET acc_per_unit = ?, rain_total = rain_total + CAST(? AS DECIMAL(38,18)) WHERE pool = ?',
      [acc.toString(), fromUnits(poolRain), pool],
    );
    await conn.query(
      'INSERT INTO garden_inflows (pool, purchase_id, profit, rain, acc_after, settings_version) VALUES (?, ?, ?, ?, ?, ?)',
      [pool, purchaseId, fromUnits(profit), fromUnits(poolRain), acc.toString(), settingsId],
    );
    booked.push({ pool, rain: fromUnits(poolRain) });
  }
  return booked;
}

/** The highest inflow id of a pool (0 when there is none): where a new grove starts sharing from. */
export async function lastInflowId(conn, pool) {
  const [[r]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS id FROM garden_inflows WHERE pool = ?', [pool]);
  return Number(r.id);
}

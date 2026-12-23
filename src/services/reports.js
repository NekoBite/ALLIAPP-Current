import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, gardenPoolsOf, GARDEN_POOLS, GARDEN_POOL_NAMES, SHOE_TIERS } from './settings.js';
import { walletsStatus } from './hotwallet.js';
import { payoutStatus } from './payouts.js';

/**
 * The executive reports in the back office: one page each for RUN, the Garden and the money, and the members by shoe
 * tier. Read-only, all amounts as decimal strings (DECIMAL base units, never floats).
 */

const dec = (v) => fromUnits(toUnits(v ?? 0));
const DAY = 86_400_000;
const dayStart = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

// ------------------------------------------------------------------------------------------------ shoe tiers in SQL

/**
 * The shoe tier of `u` as a number (0 leather, 1 silver, 2 gold), the same rule as shoeTierFrom in shoes.js: the stored
 * tier is a floor; an active membership earns Silver, and Gold with `goldDirectReferrals` Silver-or-better direct
 * referrals. Takes two parameters: now, then goldDirectReferrals (and now again for the referrals).
 */
export const TIER_RANK_SQL = `GREATEST(
  GREATEST(FIELD(u.shoe_tier, 'leather', 'silver', 'gold') - 1, 0),
  CASE WHEN u.membership_expires_at > ? THEN
    CASE WHEN (SELECT COUNT(*) FROM users d WHERE d.sponsor_id = u.id AND (d.membership_expires_at > ? OR d.shoe_tier IN ('silver','gold'))) >= ? THEN 2 ELSE 1 END
  ELSE 0 END)`;
export const tierRankArgs = (now, gold) => [now, now, gold];

/** Members by shoe tier: how many, and the ALLI they hold in the app and have staked in the Garden, per tier. */
export async function membersByTier(db, { now = new Date() } = {}) {
  const { config } = await currentSettings(db);
  const [rows] = await db.query(
    `SELECT t.tier_rank, COUNT(*) AS members, SUM(t.active) AS active_members,
            COALESCE(SUM(t.alli_balance), 0) AS alli_in_app, COALESCE(SUM(t.alli_staked), 0) AS alli_staked,
            COALESCE(SUM(t.usdt), 0) AS usdt
       FROM (SELECT ${TIER_RANK_SQL} AS tier_rank, (u.membership_expires_at > ?) AS active, u.alli_balance, b.available AS usdt,
                    (SELECT COALESCE(SUM(s.alli_returned_on_sale), 0) FROM garden_stakes s WHERE s.user_id = u.id AND s.status = 'active') AS alli_staked
               FROM users u LEFT JOIN balances b ON b.user_id = u.id WHERE u.role = 'user') t
      GROUP BY t.tier_rank`,
    [...tierRankArgs(now, config.goldDirectReferrals), now],
  );
  const by = new Map(rows.map((r) => [Number(r.tier_rank), r]));
  const tiers = SHOE_TIERS.map((tier, i) => {
    const r = by.get(i);
    const inApp = toUnits(r?.alli_in_app ?? 0);
    const staked = toUnits(r?.alli_staked ?? 0);
    return {
      tier, members: Number(r?.members ?? 0), activeMembers: Number(r?.active_members ?? 0),
      alliInApp: fromUnits(inApp), alliStaked: fromUnits(staked), alliTotal: fromUnits(inApp + staked), usdt: dec(r?.usdt),
    };
  });
  const sum = (k) => fromUnits(tiers.reduce((n, t) => n + toUnits(t[k]), 0n));
  return {
    tiers,
    total: { members: tiers.reduce((n, t) => n + t.members, 0), activeMembers: tiers.reduce((n, t) => n + t.activeMembers, 0), alliInApp: sum('alliInApp'), alliStaked: sum('alliStaked'), alliTotal: sum('alliTotal'), usdt: sum('usdt') },
    goldDirectReferrals: config.goldDirectReferrals,
  };
}

// ------------------------------------------------------------------------------------------------ RUN

/** RUN at a glance: members, memberships and revenue, runs, steps and stars, commission, and 30 days day by day. */
export async function runReport(db, { now = new Date(), days = 30 } = {}) {
  const today = dayStart(now);
  const from = new Date(today.getTime() - (days - 1) * DAY);
  const d7 = new Date(today.getTime() - 6 * DAY);
  const [[m]] = await db.query(
    `SELECT COUNT(*) AS members,
            SUM(membership_expires_at > ?) AS active,
            SUM(created_at >= ?) AS new_today, SUM(created_at >= ?) AS new_7d, SUM(created_at >= ?) AS new_30d,
            SUM(membership_expires_at > ? AND membership_expires_at <= ?) AS expiring_7d
       FROM users WHERE role = 'user'`,
    [now, today, d7, from, now, new Date(now.getTime() + 7 * DAY)],
  );
  const period = async (since) => {
    const [[r]] = await db.query(
      `SELECT (SELECT COUNT(*) FROM purchases WHERE kind = 'membership' AND created_at >= ?) AS memberships,
              (SELECT COALESCE(SUM(price), 0) FROM purchases WHERE kind = 'membership' AND created_at >= ?) AS membership_revenue,
              (SELECT COALESCE(SUM(quantity), 0) FROM purchases WHERE kind = 'extra_runs' AND created_at >= ?) AS extra_runs,
              (SELECT COALESCE(SUM(price), 0) FROM purchases WHERE kind = 'extra_runs' AND created_at >= ?) AS extra_run_revenue,
              (SELECT COALESCE(SUM(amount), 0) FROM commissions WHERE created_at >= ?) AS commissions,
              (SELECT COUNT(*) FROM runs WHERE created_at >= ?) AS runs,
              (SELECT COUNT(DISTINCT user_id) FROM runs WHERE created_at >= ?) AS runners,
              (SELECT COALESCE(SUM(steps_credited), 0) FROM runs WHERE created_at >= ?) AS steps,
              (SELECT COALESCE(SUM(amount), 0) FROM star_entries WHERE kind = 'run' AND created_at >= ?) AS stars`,
      Array(9).fill(since),
    );
    const revenue = toUnits(r.membership_revenue) + toUnits(r.extra_run_revenue);
    return {
      memberships: Number(r.memberships), membershipRevenue: dec(r.membership_revenue), extraRuns: Number(r.extra_runs), extraRunRevenue: dec(r.extra_run_revenue),
      revenue: fromUnits(revenue), commissions: dec(r.commissions), net: fromUnits(revenue - toUnits(r.commissions)),
      runs: Number(r.runs), runners: Number(r.runners), steps: Number(r.steps), stars: Number(r.stars),
    };
  };
  const [daily] = await db.query(
    `SELECT d.day, COALESCE(p.memberships, 0) AS memberships, COALESCE(p.revenue, 0) AS revenue, COALESCE(r.runs, 0) AS runs, COALESCE(r.steps, 0) AS steps
       FROM (SELECT DATE(created_at) AS day FROM purchases WHERE created_at >= ? UNION SELECT DATE(created_at) FROM runs WHERE created_at >= ?) d
       LEFT JOIN (SELECT DATE(created_at) AS day, SUM(kind = 'membership') AS memberships, SUM(price) AS revenue FROM purchases WHERE created_at >= ? GROUP BY DATE(created_at)) p ON p.day = d.day
       LEFT JOIN (SELECT DATE(created_at) AS day, COUNT(*) AS runs, SUM(steps_credited) AS steps FROM runs WHERE created_at >= ? GROUP BY DATE(created_at)) r ON r.day = d.day`,
    [from, from, from, from],
  );
  const byDay = new Map(daily.map((r) => [new Date(r.day).toISOString().slice(0, 10), r]));
  const series = Array.from({ length: days }, (_, i) => {
    const day = new Date(from.getTime() + i * DAY).toISOString().slice(0, 10);
    const r = byDay.get(day);
    return { day, memberships: Number(r?.memberships ?? 0), revenue: dec(r?.revenue), runs: Number(r?.runs ?? 0), steps: Number(r?.steps ?? 0) };
  });
  const [topRunners] = await db.query(
    `SELECT u.id, u.username, u.email, COUNT(*) AS runs, COALESCE(SUM(r.steps_credited), 0) AS steps
       FROM runs r JOIN users u ON u.id = r.user_id WHERE r.created_at >= ? GROUP BY u.id ORDER BY steps DESC LIMIT 10`,
    [from],
  );
  return {
    members: {
      total: Number(m.members ?? 0), active: Number(m.active ?? 0), newToday: Number(m.new_today ?? 0), new7Days: Number(m.new_7d ?? 0),
      new30Days: Number(m.new_30d ?? 0), expiringIn7Days: Number(m.expiring_7d ?? 0),
    },
    today: await period(today), last7Days: await period(d7), last30Days: await period(from),
    tiers: (await membersByTier(db, { now })).tiers.map((t) => ({ tier: t.tier, members: t.members, activeMembers: t.activeMembers })),
    series,
    topRunners: topRunners.map((r) => ({ id: Number(r.id), username: r.username, email: r.email, runs: Number(r.runs), steps: Number(r.steps) })),
  };
}

// ------------------------------------------------------------------------------------------------ Garden

/** The Garden at a glance: each pool's fill and pay, the ALLI staked and coming unlocked, buyback, team and fees. */
export async function gardenReport(db, { now = new Date() } = {}) {
  const { config: cfg } = await currentSettings(db);
  const pools = gardenPoolsOf(cfg);
  const today = dayStart(now);
  const d30 = new Date(today.getTime() - 29 * DAY);
  const soon = new Date(now.getTime() + 30 * DAY);
  const out = [];
  for (const key of GARDEN_POOLS) {
    const [[p]] = await db.query('SELECT seeds_staked, paid_total, kept_total FROM garden_pools WHERE pool = ?', [key]);
    const [[s]] = await db.query(
      `SELECT COUNT(DISTINCT user_id) AS stakers, COUNT(*) AS plantings, COALESCE(SUM(alli_returned_on_sale), 0) AS alli, COALESCE(SUM(usdt_returned_on_sale), 0) AS usdt
         FROM garden_stakes WHERE tree = ? AND status = 'active'`, [key],
    );
    const [[i]] = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN created_at >= ? THEN paid END), 0) AS paid_today, COALESCE(SUM(CASE WHEN created_at >= ? THEN paid END), 0) AS paid_30d,
              COALESCE(SUM(CASE WHEN created_at >= ? THEN kept END), 0) AS kept_30d
         FROM garden_inflows WHERE pool = ? AND created_at >= ?`, [today, d30, d30, key, d30],
    );
    const [[w]] = await db.query('SELECT COUNT(*) AS n FROM garden_whitelist WHERE pool = ?', [key]);
    out.push({
      pool: key, name: GARDEN_POOL_NAMES[key], active: pools[key].active, pctOfSale: pools[key].pctOfSale,
      seedsStaked: Number(p.seeds_staked), capSeeds: pools[key].capSeeds, filled: Number(p.seeds_staked) / pools[key].capSeeds,
      stakers: Number(s.stakers), plantings: Number(s.plantings), alliStaked: dec(s.alli), usdtToReturn: dec(s.usdt), whitelist: Number(w.n),
      paidToday: dec(i.paid_today), paid30Days: dec(i.paid_30d), kept30Days: dec(i.kept_30d), paidTotal: dec(p.paid_total), keptTotal: dec(p.kept_total),
    });
  }
  const [[unlock]] = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN lock_until <= ? THEN alli_returned_on_sale END), 0) AS unlocked,
            COALESCE(SUM(CASE WHEN lock_until > ? AND lock_until <= ? THEN alli_returned_on_sale END), 0) AS next_30d,
            COALESCE(SUM(CASE WHEN lock_until > ? THEN alli_returned_on_sale END), 0) AS later,
            COALESCE(SUM(CASE WHEN lock_until <= ? THEN usdt_returned_on_sale END), 0) AS usdt_unlocked,
            COALESCE(SUM(CASE WHEN lock_until > ? AND lock_until <= ? THEN usdt_returned_on_sale END), 0) AS usdt_next_30d,
            COALESCE(SUM(CASE WHEN lock_until > ? THEN usdt_returned_on_sale END), 0) AS usdt_later,
            COUNT(DISTINCT user_id) AS stakers
       FROM garden_stakes WHERE status = 'active'`,
    [now, now, soon, soon, now, now, soon, soon],
  );
  const [[pending]] = await db.query("SELECT COUNT(*) AS n, COALESCE(SUM(trees), 0) AS trees FROM garden_stakes WHERE status = 'pending_approval'");
  const [alloc] = await db.query(
    'SELECT bucket, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN created_at >= ? THEN amount END), 0) AS d30 FROM garden_allocations GROUP BY bucket', [d30],
  );
  const allocations = { buyback: { total: '0', last30Days: '0' }, team: { total: '0', last30Days: '0' } };
  for (const a of alloc) allocations[a.bucket] = { total: dec(a.total), last30Days: dec(a.d30) };
  const [[fees]] = await db.query("SELECT COALESCE(SUM(-amount), 0) AS total, COUNT(*) AS n FROM alli_entries WHERE kind = 'garden_collect_fee'");
  const [[unpicked]] = await db.query("SELECT COALESCE(SUM(unpicked), 0) AS v FROM garden_stakes WHERE status = 'active'");
  const [top] = await db.query(
    `SELECT u.id, u.username, u.email, SUM(s.trees) AS trees, COALESCE(SUM(s.alli_returned_on_sale), 0) AS alli, COALESCE(SUM(s.earned_total), 0) AS earned
       FROM garden_stakes s JOIN users u ON u.id = s.user_id WHERE s.status = 'active' GROUP BY u.id ORDER BY alli DESC LIMIT 10`,
  );
  const sum = (k) => fromUnits(out.reduce((n, p) => n + toUnits(p[k]), 0n));
  return {
    enabled: cfg.gardenEnabled, collectAllFeeAlli: cfg.gardenCollectAllFeeAlli, lockMonths: cfg.gardenLockMonths,
    pools: out,
    totals: {
      stakers: Number(unlock.stakers), alliStaked: sum('alliStaked'), paidToday: sum('paidToday'), paid30Days: sum('paid30Days'),
      kept30Days: sum('kept30Days'), paidTotal: sum('paidTotal'), keptTotal: sum('keptTotal'),
    },
    unlocking: { unlockedNow: dec(unlock.unlocked), next30Days: dec(unlock.next_30d), later: dec(unlock.later), usdt: { unlockedNow: dec(unlock.usdt_unlocked), next30Days: dec(unlock.usdt_next_30d), later: dec(unlock.usdt_later) } },
    pendingApprovals: { plantings: Number(pending.n), trees: Number(pending.trees) },
    allocations,
    collectFees: { alli: dec(fees.total), count: Number(fees.n) },
    notPickedUp: dec(unpicked.v),
    topStakers: top.map((r) => ({ id: Number(r.id), username: r.username, email: r.email, trees: Number(r.trees), alli: dec(r.alli), earned: dec(r.earned) })),
  };
}

// ------------------------------------------------------------------------------------------------ money

/**
 * What the system owes members and what it holds, in USDT and ALLI, and the difference: how much has to be kept for
 * every withdrawal to be paid. Owed = members' balances + withdrawals on their way (+ Garden stakes that can be
 * taken out, in the currency they return). Held = the hot wallet, the treasury and deposits not yet swept, as the workers last read the chain.
 */
export async function financeReport(db, { now = new Date() } = {}) {
  const today = dayStart(now);
  const d30 = new Date(today.getTime() - 29 * DAY);
  const soon = new Date(now.getTime() + 30 * DAY);
  const [[o]] = await db.query(
    `SELECT (SELECT COALESCE(SUM(available), 0) FROM balances) AS usdt_balances,
            (SELECT COALESCE(SUM(alli_balance), 0) FROM users) AS alli_balances,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'USDT' AND status IN ('pending_review','approved','sending')) AS usdt_queue,
            (SELECT COUNT(*) FROM withdrawals WHERE currency = 'USDT' AND status IN ('pending_review','approved','sending')) AS usdt_queue_n,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'ALLI' AND status IN ('pending_review','approved','sending')) AS alli_queue,
            (SELECT COUNT(*) FROM withdrawals WHERE currency = 'ALLI' AND status IN ('pending_review','approved','sending')) AS alli_queue_n,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'USDT' AND status = 'approved') AS usdt_approved,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'ALLI' AND status = 'approved') AS alli_approved,
            (SELECT COALESCE(SUM(alli_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until <= ?) AS garden_unlocked,
            (SELECT COALESCE(SUM(alli_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until > ? AND lock_until <= ?) AS garden_30d,
            (SELECT COALESCE(SUM(alli_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until > ?) AS garden_later,
            (SELECT COALESCE(SUM(usdt_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until <= ?) AS garden_usdt_unlocked,
            (SELECT COALESCE(SUM(usdt_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until > ? AND lock_until <= ?) AS garden_usdt_30d,
            (SELECT COALESCE(SUM(usdt_returned_on_sale), 0) FROM garden_stakes WHERE status = 'active' AND lock_until > ?) AS garden_usdt_later,
            (SELECT COALESCE(SUM(amount), 0) FROM deposits WHERE swept_at IS NULL) AS usdt_unswept,
            (SELECT COALESCE(SUM(amount), 0) FROM alli_deposits WHERE swept_at IS NULL) AS alli_unswept`,
    [now, now, soon, soon, now, now, soon, soon],
  );
  const wallets = await walletsStatus(db);
  const payout = await payoutStatus(db);
  const held = (token) => {
    const hot = toUnits(wallets?.hot?.[token] ?? 0);
    const treasury = toUnits(wallets?.treasury?.[token] ?? 0);
    return { hot, treasury };
  };
  const u = held('usdt');
  const a = held('alli');
  const usdtOwed = toUnits(o.usdt_balances) + toUnits(o.usdt_queue) + toUnits(o.garden_usdt_unlocked);
  const usdtOwedAll = usdtOwed + toUnits(o.garden_usdt_30d) + toUnits(o.garden_usdt_later);
  const usdtHeld = u.hot + u.treasury + toUnits(o.usdt_unswept);
  const alliWithdrawable = toUnits(o.alli_balances) + toUnits(o.alli_queue);
  const gardenNow = toUnits(o.garden_unlocked);
  const alliOwedNow = alliWithdrawable + gardenNow;
  const alliOwedAll = alliOwedNow + toUnits(o.garden_30d) + toUnits(o.garden_later);
  const alliHeld = a.hot + a.treasury + toUnits(o.alli_unswept);
  const cover = (held, owed) => ({ surplus: fromUnits(held - owed), short: held < owed, shortBy: fromUnits(held < owed ? owed - held : 0n), ratio: owed > 0n ? Number((held * 10000n) / owed) / 10000 : null });

  const [[flows]] = await db.query(
    `SELECT (SELECT COALESCE(SUM(amount), 0) FROM deposits WHERE created_at >= ?) AS usdt_in,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'USDT' AND status = 'sent' AND sent_at >= ?) AS usdt_out,
            (SELECT COALESCE(SUM(amount), 0) FROM alli_deposits WHERE created_at >= ?) AS alli_in,
            (SELECT COALESCE(SUM(net_amount), 0) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent' AND sent_at >= ?) AS alli_out,
            (SELECT COALESCE(SUM(price), 0) FROM purchases WHERE created_at >= ?) AS revenue,
            (SELECT COALESCE(SUM(amount), 0) FROM commissions WHERE created_at >= ?) AS commissions,
            (SELECT COALESCE(SUM(fee), 0) FROM withdrawals WHERE status = 'sent' AND currency = 'USDT' AND sent_at >= ?) AS fees`,
    Array(7).fill(d30),
  );
  return {
    walletsReadAt: wallets?.at ?? null,
    usdt: {
      owed: { memberBalances: dec(o.usdt_balances), withdrawalsOnTheirWay: dec(o.usdt_queue), withdrawalsCount: Number(o.usdt_queue_n),
        gardenUnlocked: dec(o.garden_usdt_unlocked), gardenNext30Days: dec(o.garden_usdt_30d), gardenLater: dec(o.garden_usdt_later), total: fromUnits(usdtOwed), totalWithGarden: fromUnits(usdtOwedAll) },
      held: { hotWallet: fromUnits(u.hot), treasury: fromUnits(u.treasury), unsweptDeposits: dec(o.usdt_unswept), total: fromUnits(usdtHeld) },
      coverage: cover(usdtHeld, usdtOwed),
      coverageWithGarden: cover(usdtHeld, usdtOwedAll),
      // What the hot wallet itself must hold for the approved queue to go out now.
      hotWalletNeededNow: dec(o.usdt_approved), hotWalletShortNow: u.hot < toUnits(o.usdt_approved) ? fromUnits(toUnits(o.usdt_approved) - u.hot) : '0',
    },
    alli: {
      owed: {
        memberBalances: dec(o.alli_balances), withdrawalsOnTheirWay: dec(o.alli_queue), withdrawalsCount: Number(o.alli_queue_n),
        gardenUnlocked: fromUnits(gardenNow), gardenNext30Days: dec(o.garden_30d), gardenLater: dec(o.garden_later),
        totalNow: fromUnits(alliOwedNow), totalWithGarden: fromUnits(alliOwedAll),
      },
      held: { hotWallet: fromUnits(a.hot), treasury: fromUnits(a.treasury), unsweptDeposits: dec(o.alli_unswept), total: fromUnits(alliHeld) },
      coverageNow: cover(alliHeld, alliOwedNow),
      coverageWithGarden: cover(alliHeld, alliOwedAll),
      hotWalletNeededNow: dec(o.alli_approved), hotWalletShortNow: a.hot < toUnits(o.alli_approved) ? fromUnits(toUnits(o.alli_approved) - a.hot) : '0',
    },
    gas: { bnb: wallets?.hot?.bnb ?? payout?.bnb ?? null, low: !!wallets?.lowBnb },
    last30Days: {
      usdtDeposited: dec(flows.usdt_in), usdtWithdrawn: dec(flows.usdt_out), alliDeposited: dec(flows.alli_in), alliWithdrawn: dec(flows.alli_out),
      revenue: dec(flows.revenue), commissions: dec(flows.commissions), withdrawalFees: dec(flows.fees),
    },
  };
}

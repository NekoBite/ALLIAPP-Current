import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, gardenPoolsOf, GARDEN_POOL_NAMES, levelAmount, ValidationError } from './settings.js';
import { balanceOf, post } from './ledger.js';
import { isActiveMember } from './users.js';
import { notify } from './notify.js';
import { audit } from './audit.js';
import { orderBy } from '../lib/sort.js';
import { GARDEN_POOLS, ONE, lockPool, saleSplit } from './gardenPool.js';

/**
 * The Garden: staking in five pools (docs/garden-design.md, "Five pools"). Members stake ALLI from their in-app balance
 * into the pools that let them (whitelist or ALLI RUN membership permitting), or buy seeds with USDT in the pools whose
 * `seedCurrency` is USDT (the USDT tree at the start; staff choose per pool),
 * and staff give seeds in any pool (the investors' and
 * the owner's pools. Every sale pays stakers straight into their wallet (gardenPool.js); picking up the fruit in the app
 * is a record and a popup, no money moves then. Staked ALLI is locked for `gardenLockMonths`, then can be taken out,
 * all or part, and the share falls with it.
 *
 * Money rules, as everywhere: USDT moves only through ledger.post (or the set-based equivalent in gardenPool.js), ALLI
 * only with an alli_entries row; lock the member's row first, then the pool's, then any balance.
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const ISOLATION = { isolation: 'READ COMMITTED' };
/** Who stakes into each pool. */
/** Who may stake into a pool themselves: 'staff' (only staff give seeds), 'whitelist', 'runMembers' or 'anyone'. */
export function accessOf(pc) {
  if (!pc.memberStaking) return 'staff';
  if (pc.whitelistOnly) return 'whitelist';
  if (pc.requireMembership) return 'runMembers';
  return 'anyone';
}

async function isWhitelisted(conn, pool, userId) {
  const [[r]] = await conn.query('SELECT 1 AS ok FROM garden_whitelist WHERE pool = ? AND user_id = ?', [pool, userId]);
  return !!r;
}

/**
 * Why this member cannot stake in this pool themselves, or null when they can. Both rules apply when both are on: on the
 * whitelist, and an active ALLI RUN membership.
 */
async function stakeRefusal(conn, pool, pc, user, now) {
  if (!pc.memberStaking) return `The ${GARDEN_POOL_NAMES[pool]} pool is given by the ALLI team.`;
  if (pc.whitelistOnly && !(await isWhitelisted(conn, pool, user.id))) return `The ${GARDEN_POOL_NAMES[pool]} pool is for members on its whitelist.`;
  if (pc.requireMembership && !isActiveMember(user, now)) return `The ${GARDEN_POOL_NAMES[pool]} pool is for ALLI RUN members with an active membership.`;
  return null;
}
/** A pool's seeds are paid for in the currency staff chose. A screen loaded before they changed it must not charge the other one. */
function requireCurrency(pool, pc, currency) {
  if (pc.seedCurrency !== currency) throw refuse(409, `Seeds in the ${GARDEN_POOL_NAMES[pool]} pool are now bought with ${pc.seedCurrency}. Refresh and try again.`);
}

/** The pool's price or payout needs today's ALLI price: it comes out in the other currency, and staff set no fixed amount. */
const needsAlliPrice = (pc) => pc.returnSize === '' && pc.seedCurrency !== pc.returnCurrency;

/** What `seeds` new seeds of a pool come out as after their lock. Null when that needs an ALLI price and none is set. */
function returnsFor(pc, cfg, seeds) {
  const currency = pc.returnCurrency;
  const n = BigInt(seeds);
  if (pc.returnSize !== '') return { currency, units: toUnits(pc.returnSize) * n };
  const paid = toUnits(pc.seedSize) * n;
  if (!needsAlliPrice(pc)) return { currency, units: paid };
  const alliPrice = toUnits(cfg.alliPriceUsdt);
  if (alliPrice <= 0n) return null;
  return { currency, units: currency === 'ALLI' ? (paid * ONE) / alliPrice : (paid * alliPrice) / ONE };
}

/**
 * The terms of a new seed, in one string the app shows a purchase from and sends back with it. If staff changed them in
 * between, the purchase is refused: a member only ever buys what they were shown.
 */
const termsOf = (pc, cfg) => [pc.seedSize, pc.seedCurrency, pc.returnSize || `auto@${needsAlliPrice(pc) ? cfg.alliPriceUsdt : ''}`, pc.returnCurrency, cfg.gardenLockMonths].join('|');
function requireTerms(pc, cfg, terms) {
  if (terms !== null && terms !== undefined && terms !== termsOf(pc, cfg)) throw refuse(409, 'The terms of this tree have just changed. Check them and try again.');
}

/** What a stake returns, for its two columns: the ALLI, or the USDT; the other stays null. */
const returnColumns = ({ currency, units }) => ({ alli: currency === 'ALLI' ? fromUnits(units) : null, usdt: currency === 'USDT' ? fromUnits(units) : null });
/** The amount an existing stake returns, whichever its currency. */
const heldBy = (s) => (s.return_currency === 'USDT' ? s.usdt_returned_on_sale : s.alli_returned_on_sale);

export function cleanKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || key.length > 64) throw new ValidationError('An Idempotency-Key header is required');
  return key;
}
const addMonths = (from, months) => {
  const d = new Date(from.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
};
const fmt = (units) => Number(fromUnits(units)).toLocaleString('en-US', { maximumFractionDigits: 6 });

async function getMember(conn, userId) {
  const [[u]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!u) throw refuse(404, 'Member not found');
  if (u.suspended_at) throw refuse(403, 'This account is suspended. Contact support.');
  return u;
}

const seedsOf = (raw, what = 'seeds') => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) throw new ValidationError(`Choose how many ${what} (a whole number)`);
  return n;
};

/** Room left in a pool, in seeds. */
const roomIn = (poolRow, poolCfg) => poolCfg.capSeeds - Number(poolRow.seeds_staked);

async function changePoolSeeds(conn, pool, delta) {
  await conn.query('UPDATE garden_pools SET seeds_staked = seeds_staked + ? WHERE pool = ?', [delta, pool]);
}

// ------------------------------------------------------------------------------------------------ staking ALLI

/** A member stakes ALLI from their in-app balance, in whole seeds, into a pool that lets them. */
export async function stakeAlli(ctx, userId, { pool, seeds: rawSeeds, terms = null, idempotencyKey, ip = null, now = new Date() }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Choose a pool to stake ALLI in');
  const seeds = seedsOf(rawSeeds);
  const key = cleanKey(idempotencyKey);
  const out = await withTx(ctx.db, async (conn) => {
    // The pool before the member: the lock order in gardenPool.js.
    const row = await lockPool(conn, pool);
    const u = await getMember(conn, userId);
    const [[dupe]] = await conn.query('SELECT * FROM garden_stakes WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) return { repeated: true, stakeId: Number(dupe.id), pool: dupe.tree, seeds: dupe.trees, alliStaked: fromUnits(toUnits(dupe.alli_paid ?? '0')), lockUntil: dupe.lock_until };

    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const pc = gardenPoolsOf(cfg)[pool];
    if (!cfg.gardenEnabled || !pc.active) throw refuse(403, `The ${GARDEN_POOL_NAMES[pool]} pool is not open yet.`);
    requireCurrency(pool, pc, 'ALLI');
    requireTerms(pc, cfg, terms);
    const why = await stakeRefusal(conn, pool, pc, u, now);
    if (why) throw refuse(403, why);
    const room = roomIn(row, pc);
    if (seeds > room) throw new ValidationError(room > 0 ? `This pool has room for ${room} more seed${room === 1 ? '' : 's'}` : 'This pool is full. Room opens when someone takes ALLI out.');
    const returns = returnsFor(pc, cfg, seeds);
    if (!returns) throw refuse(403, 'This pool is closed until the ALLI price is set.');
    const back = returnColumns(returns);
    const alli = toUnits(pc.seedSize) * BigInt(seeds);
    const balance = toUnits(u.alli_balance);
    if (balance < alli) throw new ValidationError(`You need ${fmt(alli)} ALLI in your ALLI APP balance (you have ${fmt(balance)})`);

    const after = balance - alli;
    await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), userId]);
    const [e] = await conn.query(
      `INSERT INTO alli_entries (user_id, kind, amount, balance_after, idempotency_key, config_version_id) VALUES (?, 'garden_stake', ?, ?, ?, ?)`,
      [userId, fromUnits(-alli), fromUnits(after), key, settingsId],
    );
    const lockUntil = addMonths(now, cfg.gardenLockMonths);
    const [ins] = await conn.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, seed_size, price_per_tree, price_currency, alli_paid, return_currency, alli_returned_on_sale, usdt_returned_on_sale,
                                  status, planted_at, lock_until, source, settings_version, idempotency_key, planted_by)
       VALUES (?, ?, ?, ?, ?, 'ALLI', ?, ?, ?, ?, 'active', ?, ?, 'self', ?, ?, ?)`,
      [userId, pool, seeds, pc.seedSize, pc.seedSize, fromUnits(alli), returns.currency, back.alli, back.usdt, now, lockUntil, settingsId, key, userId],
    );
    await changePoolSeeds(conn, pool, seeds);
    await notify(conn, userId, {
      kind: 'garden', title: `${seeds} seed${seeds === 1 ? '' : 's'} planted`,
      body: `You staked ${fmt(alli)} ALLI in the ${GARDEN_POOL_NAMES[pool]} pool. It shares in every ALLI APP sale from now on, straight into your wallet, and is locked until ${lockUntil.toISOString().slice(0, 10)}, then comes out as ${fmt(returns.units)} ${returns.currency}.`,
      link: '/garden', cta: 'Open your Garden', email: false,
    });
    return { repeated: false, stakeId: Number(ins.insertId), pool, seeds, alliStaked: fromUnits(alli), returned: fromUnits(returns.units), returnCurrency: returns.currency, alliBalance: fromUnits(after), lockUntil, alliEntryId: Number(e.insertId) };
  }, ISOLATION);
  if (!out.repeated) await audit(ctx.db, { actorId: userId, ip, action: 'garden.stake', details: { stakeId: out.stakeId, pool, seeds, alli: out.alliStaked } });
  return out;
}

// ------------------------------------------------------------------------------------------------ seeds bought with USDT

/**
 * Garden referral commission on a planting paid for outside the member's ALLI: seeds bought with USDT pay USDT, a staff
 * planting (in any pool) pays ALLI (percent levels only). Each sponsor at their own position; lapsed sponsors skipped when the setting says so.
 */
async function payGardenCommission(conn, { stake, buyer, cfg, settingsId, now }) {
  const gc = cfg.gardenCommission;
  if (!gc.levels.length) return [];
  const usdt = stake.price_currency === 'USDT';
  if (!usdt && !gc.onStaffPlantings) return [];
  const base = toUnits((usdt ? stake.usdt_paid : stake.alli_paid) ?? '0');
  const paid = [];
  let sponsorId = buyer.sponsor_id;
  const seen = new Set();
  for (let position = 1; sponsorId && !seen.has(sponsorId) && position <= gc.levels.length; position++) {
    seen.add(sponsorId);
    const [[sponsor]] = await conn.query('SELECT * FROM users WHERE id = ?', [sponsorId]);
    if (!sponsor) break;
    const level = gc.levels[position - 1];
    if (!gc.requireActiveMembership || isActiveMember(sponsor, now)) {
      let amount = 0n;
      if (level.type === 'percent') amount = levelAmount(level, base);
      else if (usdt) amount = toUnits(level.value) * BigInt(stake.trees);
      if (amount > 0n) {
        let ledgerId = null;
        let alliId = null;
        if (usdt) {
          ledgerId = await post(conn, { userId: sponsor.id, amount, kind: 'garden_commission', refType: 'garden_stake', refId: stake.id });
        } else {
          const [[s]] = await conn.query('SELECT alli_balance FROM users WHERE id = ? FOR UPDATE', [sponsor.id]);
          const after = toUnits(s.alli_balance) + amount;
          await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), sponsor.id]);
          const [r] = await conn.query(
            `INSERT INTO alli_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'garden_commission', ?, ?, ?)`,
            [sponsor.id, fromUnits(amount), fromUnits(after), settingsId],
          );
          alliId = Number(r.insertId);
        }
        const cur = usdt ? 'USDT' : 'ALLI';
        await conn.query(
          `INSERT INTO garden_commissions (stake_id, sponsor_id, generation, rule, currency, amount, ledger_entry_id, alli_entry_id, settings_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [stake.id, sponsor.id, position, `${level.type}:${level.value}`, cur, fromUnits(amount), ledgerId, alliId, settingsId],
        );
        paid.push({ generation: position, userId: sponsor.id, amount: fromUnits(amount), currency: cur });
        await notify(conn, sponsor.id, {
          kind: 'commission', title: `You earned ${fmt(amount)} ${cur}`,
          body: `A member of your team (Gen ${position}) planted ${stake.trees} Garden seed${stake.trees === 1 ? '' : 's'}. ${fmt(amount)} ${cur} commission is in your balance.`,
          link: '/garden', cta: 'See your team', email: false,
        });
      }
    }
    sponsorId = sponsor.sponsor_id;
  }
  return paid;
}

/**
 * A member buys seeds with their USDT balance, in a pool whose seeds are sold for USDT (the USDT tree unless they say
 * otherwise). What it comes out as is the pool's setting, fixed now.
 */
export async function buyUsdtSeeds(ctx, userId, { pool = 'usdt', seeds: rawSeeds, terms = null, idempotencyKey, ip = null, now = new Date() }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Choose a pool to buy seeds in');
  const seeds = seedsOf(rawSeeds);
  const key = cleanKey(idempotencyKey);
  const out = await withTx(ctx.db, async (conn) => {
    const row = await lockPool(conn, pool); // the pool before the member and the balance: see gardenPool.js
    const buyer = await getMember(conn, userId);
    const [[dupe]] = await conn.query('SELECT * FROM garden_stakes WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) return { repeated: true, stakeId: Number(dupe.id), pool: dupe.tree, seeds: dupe.trees, usdtPaid: fromUnits(toUnits(dupe.usdt_paid ?? '0')), alliReturnedOnSale: dupe.alli_returned_on_sale === null ? null : fromUnits(toUnits(dupe.alli_returned_on_sale)), returned: fromUnits(toUnits(heldBy(dupe))), returnCurrency: dupe.return_currency, lockUntil: dupe.lock_until };
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const pc = gardenPoolsOf(cfg)[pool];
    if (!cfg.gardenEnabled || !pc.active) throw refuse(403, `The ${GARDEN_POOL_NAMES[pool]} pool is not open yet.`);
    requireCurrency(pool, pc, 'USDT');
    requireTerms(pc, cfg, terms);
    const why = await stakeRefusal(conn, pool, pc, buyer, now);
    if (why) throw refuse(403, why);
    const returns = returnsFor(pc, cfg, seeds);
    if (!returns) throw refuse(403, 'This pool is closed until the ALLI price is set.');
    const back = returnColumns(returns);
    const room = roomIn(row, pc);
    if (seeds > room) throw new ValidationError(room > 0 ? `This pool has room for ${room} more seed${room === 1 ? '' : 's'}` : 'This pool is full. Room opens when someone takes ALLI out.');
    const usdt = toUnits(pc.seedSize) * BigInt(seeds);
    const lockUntil = addMonths(now, cfg.gardenLockMonths);
    const [ins] = await conn.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, seed_size, price_per_tree, price_currency, value, usdt_paid, alli_price_at_plant, return_currency, alli_returned_on_sale, usdt_returned_on_sale,
                                  status, planted_at, lock_until, source, settings_version, idempotency_key, planted_by)
       VALUES (?, ?, ?, ?, ?, 'USDT', ?, ?, ?, ?, ?, ?, 'active', ?, ?, 'self', ?, ?, ?)`,
      [userId, pool, seeds, pc.seedSize, pc.seedSize, fromUnits(usdt), fromUnits(usdt), cfg.alliPriceUsdt, returns.currency, back.alli, back.usdt, now, lockUntil, settingsId, key, userId],
    );
    const stakeId = Number(ins.insertId);
    await post(conn, { userId, amount: -usdt, kind: 'garden_plant', refType: 'garden_stake', refId: stakeId });
    await changePoolSeeds(conn, pool, seeds);
    const commissions = await payGardenCommission(conn, { stake: { id: stakeId, price_currency: 'USDT', trees: seeds, usdt_paid: fromUnits(usdt) }, buyer, cfg, settingsId, now });
    await notify(conn, userId, {
      kind: 'garden', title: `${seeds} seed${seeds === 1 ? '' : 's'} planted`,
      body: `You paid ${fmt(usdt)} USDT in the ${GARDEN_POOL_NAMES[pool]} pool. Locked until ${lockUntil.toISOString().slice(0, 10)}, then it can be taken out as ${fmt(returns.units)} ${returns.currency}, fixed today.`,
      link: '/garden', cta: 'Open your Garden', email: false,
    });
    return { repeated: false, stakeId, pool, seeds, usdtPaid: fromUnits(usdt), alliReturnedOnSale: back.alli, returned: fromUnits(returns.units), returnCurrency: returns.currency, lockUntil, commissions };
  }, ISOLATION);
  if (!out.repeated) await audit(ctx.db, { actorId: userId, ip, action: 'garden.buy_usdt_seeds', details: { stakeId: out.stakeId, pool, seeds, usdt: out.usdtPaid } });
  return out;
}

// ------------------------------------------------------------------------------------------------ staff plantings

/** Staff plant the investors' or the owner's pool for a member (ALLI bought OTC, outside the app). */
export async function plantForMember(ctx, actor, { pool, userId, seeds: rawSeeds, alliAmount = null, lockUntil = null, otcRef, reason, note = null, ip = null, now = new Date() }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Choose a pool');
  const seeds = seedsOf(rawSeeds);
  const ref = String(otcRef ?? '').trim().slice(0, 120);
  const why = String(reason ?? '').trim().slice(0, 500);
  if (!ref) throw new ValidationError('Enter the OTC reference (deal number or payment reference)');
  if (!why) throw new ValidationError('Enter a reason for the audit log');
  let lock = null;
  if (lockUntil) {
    lock = new Date(lockUntil);
    if (Number.isNaN(lock.getTime()) || lock <= now) throw new ValidationError('The lock end date must be in the future');
  }
  // The ALLI the member takes out when they unstake, as agreed in the OTC deal. Blank: what the pool's seeds return.
  let held = null;
  if (alliAmount !== null && alliAmount !== undefined && String(alliAmount).trim() !== '') {
    try { held = toUnits(alliAmount); } catch { throw new ValidationError('The ALLI amount must be a number'); }
    if (held <= 0n) throw new ValidationError('The ALLI amount must be more than 0');
  }
  const out = await withTx(ctx.db, async (conn) => {
    const [[member]] = await conn.query('SELECT id, suspended_at FROM users WHERE id = ?', [userId]);
    if (!member) throw refuse(404, 'Member not found');
    if (member.suspended_at) throw new ValidationError('That member is suspended');
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const [ins] = await conn.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, price_currency, alli_returned_on_sale, status, source, otc_ref, reason, note, lock_until, planted_by, settings_version)
       VALUES (?, ?, ?, 'ALLI', ?, 'pending_approval', 'staff_otc', ?, ?, ?, ?, ?, ?)`,
      [userId, pool, seeds, held === null ? null : fromUnits(held), ref, why, note ? String(note).slice(0, 500) : null, lock, actor.id, settingsId],
    );
    return { id: Number(ins.insertId), needsApproval: cfg.gardenPlantApproval };
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.plant', details: { stakeId: out.id, pool, userId, seeds, alliAmount: held === null ? null : fromUnits(held), otcRef: ref, reason: why } });
  if (!out.needsApproval) return approvePlant(ctx, actor, out.id, { ip, now, skipSeparation: true });
  return { id: out.id, status: 'pending_approval' };
}

/** A second staff member approves a staff planting. The seeds count in the pool from this moment. */
export async function approvePlant(ctx, actor, stakeId, { ip = null, now = new Date(), skipSeparation = false } = {}) {
  const out = await withTx(ctx.db, async (conn) => {
    const [[peek]] = await conn.query('SELECT user_id, tree FROM garden_stakes WHERE id = ?', [stakeId]);
    if (!peek) throw refuse(404, 'Planting not found');
    const row = await lockPool(conn, peek.tree);
    const buyer = await getMember(conn, peek.user_id);
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const [[s]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
    if (s.source !== 'staff_otc') throw refuse(404, 'Planting not found');
    if (s.status !== 'pending_approval') throw refuse(409, 'This planting is not waiting for approval');
    if (!skipSeparation && Number(s.planted_by) === Number(actor.id)) throw refuse(403, 'A second staff member must approve this planting');
    const pc = gardenPoolsOf(cfg)[s.tree];
    const room = roomIn(row, pc);
    if (s.trees > room) throw new ValidationError(`That pool has room for ${room} more seed${room === 1 ? '' : 's'}`);
    // Given seeds return what the pool's seeds return today, exactly as if the member had bought them (nothing is taken
    // from their balance). An ALLI amount staff set when giving them (the OTC deal) wins over that.
    const returns = s.alli_returned_on_sale !== null
      ? { currency: 'ALLI', units: toUnits(s.alli_returned_on_sale) }
      : returnsFor(pc, cfg, s.trees);
    if (!returns) throw new ValidationError('Set the ALLI price before giving seeds in this pool');
    const back = returnColumns(returns);
    // The ALLI put in for them, which commission is worked out on: none when the seeds are USDT in and USDT out.
    const alliIn = back.alli ?? (pc.seedCurrency === 'ALLI' ? fromUnits(toUnits(pc.seedSize) * BigInt(s.trees)) : null);
    const lockUntil = s.lock_until ? new Date(s.lock_until) : addMonths(now, cfg.gardenLockMonths);
    await conn.query(
      `UPDATE garden_stakes SET seed_size = ?, price_per_tree = ?, alli_paid = ?, return_currency = ?, alli_returned_on_sale = ?, usdt_returned_on_sale = ?, alli_price_at_plant = ?,
              status = 'active', planted_at = ?, lock_until = ?, approved_by = ?, settings_version = ? WHERE id = ?`,
      [pc.seedSize, pc.seedSize, alliIn, returns.currency, back.alli, back.usdt, cfg.alliPriceUsdt, now, lockUntil, actor.id, settingsId, s.id],
    );
    await changePoolSeeds(conn, s.tree, s.trees);
    const commissions = await payGardenCommission(conn, { stake: { ...s, alli_paid: alliIn }, buyer, cfg, settingsId, now });
    await notify(conn, s.user_id, {
      kind: 'garden', title: `${s.trees} seed${s.trees === 1 ? '' : 's'} planted for you`,
      body: `They are in the ${GARDEN_POOL_NAMES[s.tree]} pool. They share in every ALLI APP sale, straight into your wallet, and are locked until ${lockUntil.toISOString().slice(0, 10)}, then come out as ${fmt(returns.units)} ${returns.currency}.${s.note ? ` ${s.note}` : ''}`,
      link: '/garden', cta: 'Open your Garden',
    });
    return { id: Number(s.id), userId: s.user_id, pool: s.tree, seeds: s.trees, alliStaked: back.alli, returned: fromUnits(returns.units), returnCurrency: returns.currency, lockUntil, commissions };
  }, ISOLATION);
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.approve', details: out });
  return { ...out, status: 'active' };
}

export async function rejectPlant(ctx, actor, stakeId, { reason = null, ip = null } = {}) {
  const res = await withTx(ctx.db, async (conn) => {
    const [[s]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
    if (!s || s.source !== 'staff_otc') throw refuse(404, 'Planting not found');
    if (s.status !== 'pending_approval') throw refuse(409, 'This planting is not waiting for approval');
    await conn.query("UPDATE garden_stakes SET status = 'rejected', approved_by = ? WHERE id = ?", [actor.id, s.id]);
    return { id: Number(s.id), userId: s.user_id };
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.reject', details: { ...res, reason: reason ? String(reason).slice(0, 500) : null } });
  return { ...res, status: 'rejected' };
}

/**
 * What a correction would do to stake `s`: the new trees and total return, and what goes back to the member. Trees a
 * member paid for never lose their deposit: when the correction lowers what they return, the same part of the deposit is
 * refunded. Paid in one currency and returned in the other, a lower return on the same trees is a corrected figure, not
 * a deposit taken, so only trees taken away are refunded.
 */
function correctionOf(s, cfg, room, { seeds, perTree }) {
  const held = toUnits(heldBy(s) ?? '0');
  const cur = s.return_currency;
  let units = perTree === null ? (held * BigInt(seeds)) / BigInt(s.trees) : perTree * BigInt(seeds);
  if (seeds > 0 && units < held && held - units < BigInt(seeds)) units = held; // a total that does not divide evenly
  if (seeds === s.trees && units === held) throw new ValidationError('Nothing to change: these are the trees and the amount it has now.');
  if (seeds - s.trees > Math.max(0, room)) throw new ValidationError(`That pool has room for ${Math.max(0, room)} more tree${room === 1 ? '' : 's'}`);
  if (cfg.gardenPlantApproval) {
    // Where giving trees takes two staff members, one alone cannot give more here. Dividing a stake into more trees of at
    // least today's size, for the same total, is not giving more.
    const one = returnsFor(gardenPoolsOf(cfg)[s.tree], cfg, 1);
    const divided = one && one.units > 0n && one.currency === cur && units >= one.units * BigInt(seeds);
    if (units > held || (seeds > s.trees && !divided)) throw refuse(409, 'This would give the member more than they have. Use "Give seeds to a member", which a second staff member approves.');
  }
  const paidIn = s.source !== 'self' ? null : s.usdt_paid !== null ? 'USDT' : s.alli_paid !== null ? 'ALLI' : null;
  const paid = paidIn === 'USDT' ? toUnits(s.usdt_paid) : paidIn === 'ALLI' ? toUnits(s.alli_paid) : 0n;
  let refund = 0n;
  if (seeds === 0) refund = paid;
  else if (units < held) {
    if (paidIn === cur) refund = (paid * (held - units)) / held;
    else if (seeds < s.trees) refund = (paid * BigInt(s.trees - seeds)) / BigInt(s.trees);
  }
  return { held, units, paidIn, paid, refund };
}

/**
 * Corrects any active stake, in any pool, given by staff or paid for by the member: how many trees it is (0 takes them
 * all away) and what each returns when the lock ends (blank: what each returns now). `expected` is what the staff member
 * saw, so nothing is changed on figures that have moved. `preview` answers what would happen and changes nothing. The
 * lock, what the trees already earned and commission already paid on them stay.
 */
export async function correctTrees(ctx, actor, stakeId, { seeds: rawSeeds, perTree: rawEach = null, expected = null, noRefund = false, preview = false, reason, ip = null, now = new Date() }) {
  const why = String(reason ?? '').trim().slice(0, 500);
  if (!why) throw new ValidationError('Enter a reason for the audit log');
  const seeds = Number(rawSeeds);
  if (rawSeeds === null || rawSeeds === undefined || String(rawSeeds).trim() === '' || !Number.isSafeInteger(seeds) || seeds < 0) throw new ValidationError('Enter how many trees it should be (0 takes them all away)');
  if (noRefund && seeds === 0) throw new ValidationError('Taking all the trees away always refunds what the member paid.');
  let perTree = null;
  if (seeds > 0 && rawEach !== null && rawEach !== undefined && String(rawEach).trim() !== '') {
    try { perTree = toUnits(String(rawEach).replaceAll(',', '').trim()); } catch { throw new ValidationError('What each tree returns must be a number'); }
    if (perTree <= 0n) throw new ValidationError('What each tree returns must be more than 0');
  }
  const out = await withTx(ctx.db, async (conn) => {
    const [[peek]] = await conn.query('SELECT tree, user_id FROM garden_stakes WHERE id = ?', [stakeId]);
    if (!peek) throw refuse(404, 'Stake not found');
    const row = await lockPool(conn, peek.tree); // the pool before the member: see gardenPool.js
    const [[u]] = await conn.query('SELECT id, alli_balance FROM users WHERE id = ? FOR UPDATE', [peek.user_id]);
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const [[s]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
    if (s.status !== 'active') throw refuse(409, 'Only active trees can be corrected.');
    if (expected) {
      let same = false;
      try { same = Number(expected.seeds) === s.trees && toUnits(String(expected.returned)) === toUnits(heldBy(s) ?? '0'); } catch { /* not numbers */ }
      if (!same) throw refuse(409, 'These trees have changed since this page was loaded. Nothing was corrected. Reload and try again.');
    }
    const { held, units, paidIn, paid, refund: due } = correctionOf(s, cfg, roomIn(row, gardenPoolsOf(cfg)[s.tree]), { seeds, perTree });
    // Not refunded: a split whose other half is another stake of theirs. This stake's paid amount falls by it all the same,
    // so that a later refund (a buy-back) of both stakes does not pay it twice.
    const refund = noRefund ? 0n : due;
    const [others] = await conn.query("SELECT trees, return_currency, alli_returned_on_sale, usdt_returned_on_sale FROM garden_stakes WHERE user_id = ? AND tree = ? AND status = 'active' AND return_currency = ? AND id <> ?", [s.user_id, s.tree, s.return_currency, s.id]);
    const answer = {
      id: Number(s.id), userId: s.user_id, pool: s.tree, returnCurrency: s.return_currency,
      before: { seeds: s.trees, returned: fromUnits(held) }, after: { seeds, returned: fromUnits(units) },
      paid: fromUnits(paid), paidCurrency: paidIn, refund: fromUnits(refund), notRefunded: fromUnits(due - refund),
      others: { seeds: others.reduce((n, o) => n + o.trees, 0), returned: fromUnits(others.reduce((n, o) => n + toUnits(heldBy(o) ?? '0'), 0n)) },
    };
    if (preview) return answer;

    const back = returnColumns({ currency: s.return_currency, units });
    const left = fromUnits(paid - due);
    const each = paidIn && seeds ? fromUnits((paid - due) / BigInt(seeds)) : null;
    // ALLI recorded as paid on trees staff gave is what they return: nobody paid it.
    const alliPaid = s.alli_paid === null ? null : paidIn === 'ALLI' ? left : paidIn === null && s.return_currency === 'ALLI' ? fromUnits(units) : s.alli_paid;
    const value = s.value === null || paid === 0n ? s.value : fromUnits((toUnits(s.value) * (paid - due)) / paid);
    await conn.query(
      `UPDATE garden_stakes SET trees = ?, alli_returned_on_sale = ?, usdt_returned_on_sale = ?, alli_paid = ?, usdt_paid = ?, value = ?,
              seed_size = COALESCE(?, seed_size), price_per_tree = COALESCE(?, price_per_tree), status = ?, sold_at = ? WHERE id = ?`,
      [seeds || s.trees, back.alli, back.usdt, alliPaid, paidIn === 'USDT' ? left : s.usdt_paid, value, each, each, seeds ? 'active' : 'sold', seeds ? null : now, s.id],
    );
    if (seeds !== s.trees) await changePoolSeeds(conn, s.tree, seeds - s.trees);
    if (refund > 0n && paidIn === 'USDT') {
      await post(conn, { userId: s.user_id, amount: refund, kind: 'garden_unstake', refType: 'garden_stake', refId: Number(s.id) });
    } else if (refund > 0n) {
      const after = fromUnits(toUnits(u.alli_balance) + refund);
      await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [after, s.user_id]);
      await conn.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'garden_unstake', ?, ?, ?)", [s.user_id, fromUnits(refund), after, settingsId]);
    }
    const n = (x) => `${x} tree${x === 1 ? '' : 's'}`;
    const was = `${n(s.trees)} returning ${fmt(held)} ${s.return_currency} in total`;
    await notify(conn, s.user_id, {
      kind: 'garden', title: 'Your trees were corrected',
      body: `${seeds
        ? `We corrected your ${GARDEN_POOL_NAMES[s.tree]} stake. It was ${was}. It is now ${n(seeds)} returning ${fmt(units)} ${s.return_currency} in total when the lock ends.`
        : `We took back your ${GARDEN_POOL_NAMES[s.tree]} stake: ${was}.`}${refund > 0n ? ` ${fmt(refund)} ${paidIn} of what you paid is back in your ALLI APP balance.` : due > 0n ? ` Your stake was split, so the ${fmt(due)} ${paidIn} difference was not refunded.` : ''} Everything already earned stays yours.`,
      link: '/garden', cta: 'Open your Garden',
    });
    return answer;
  }, ISOLATION);
  if (!preview) await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.correct', details: { ...out, reason: why } });
  return out;
}

// ------------------------------------------------------------------------------------------------ taking ALLI out

/**
 * After the lock, a member takes seeds out of a stake, all or part. They get what the stake returns, in the currency and
 * the amount fixed on its planting day, in proportion: ALLI or USDT, into that in-app balance. The share falls with the seeds, and the room
 * opens for anyone else.
 */
export async function unstake(ctx, userId, stakeId, { seeds: rawSeeds, idempotencyKey, ip = null, now = new Date() }) {
  const key = cleanKey(idempotencyKey);
  const out = await withTx(ctx.db, async (conn) => {
    const [[peek]] = await conn.query('SELECT tree FROM garden_stakes WHERE id = ? AND user_id = ?', [stakeId, userId]);
    if (!peek) throw refuse(404, 'Stake not found');
    await lockPool(conn, peek.tree); // the pool before the member: see gardenPool.js
    const u = await getMember(conn, userId);
    const answer = async (seeds, currency, units) => {
      const alliNow = (await conn.query('SELECT alli_balance FROM users WHERE id = ?', [userId]))[0][0].alli_balance;
      return {
        seeds, returnCurrency: currency, returned: fromUnits(units), alliReturned: currency === 'ALLI' ? fromUnits(units) : '0',
        alliBalance: fromUnits(toUnits(alliNow)), usdtBalance: fromUnits(toUnits(await balanceOf(conn, userId))),
      };
    };
    const [[dupe]] = await conn.query('SELECT * FROM garden_unstakes WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) {
      const usdt = toUnits(dupe.usdt_returned);
      return { repeated: true, stakeId: Number(dupe.stake_id), pool: peek.tree, ...(await answer(dupe.seeds, usdt > 0n ? 'USDT' : 'ALLI', usdt > 0n ? usdt : toUnits(dupe.alli_returned))) };
    }
    const [[s]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
    if (s.status !== 'active') throw refuse(409, 'This stake is not active.');
    if (new Date(s.lock_until) > now) throw refuse(409, `This stake is locked until ${new Date(s.lock_until).toISOString().slice(0, 10)}.`);
    const seeds = rawSeeds === undefined || rawSeeds === null ? s.trees : seedsOf(rawSeeds);
    if (seeds > s.trees) throw new ValidationError(`This stake has ${s.trees} seed${s.trees === 1 ? '' : 's'}`);

    const currency = s.return_currency;
    const held = toUnits(heldBy(s));
    const units = seeds === s.trees ? held : (held * BigInt(seeds)) / BigInt(s.trees);
    let alliEntryId = null;
    let ledgerId = null;
    if (currency === 'USDT') {
      ledgerId = await post(conn, { userId, amount: units, kind: 'garden_unstake', refType: 'garden_stake', refId: Number(s.id) });
    } else {
      const after = fromUnits(toUnits(u.alli_balance) + units);
      await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [after, userId]);
      const [e] = await conn.query(
        `INSERT INTO alli_entries (user_id, kind, amount, balance_after, idempotency_key, config_version_id) VALUES (?, 'garden_unstake', ?, ?, ?, ?)`,
        [userId, fromUnits(units), after, key, s.settings_version],
      );
      alliEntryId = Number(e.insertId);
    }
    const left = s.trees - seeds;
    const rest = returnColumns({ currency, units: held - units });
    const scale = (v) => (v === null ? null : fromUnits(left === 0 ? 0n : (toUnits(v) * BigInt(left)) / BigInt(s.trees)));
    await conn.query(
      `UPDATE garden_stakes SET trees = ?, alli_returned_on_sale = ?, usdt_returned_on_sale = ?, alli_paid = ?, usdt_paid = ?, value = ?, status = ?, sold_at = ? WHERE id = ?`,
      [left === 0 ? s.trees : left, rest.alli, rest.usdt, scale(s.alli_paid), scale(s.usdt_paid), scale(s.value), left === 0 ? 'sold' : 'active', left === 0 ? now : null, s.id],
    );
    await changePoolSeeds(conn, s.tree, -seeds);
    const out = returnColumns({ currency, units });
    await conn.query(
      'INSERT INTO garden_unstakes (stake_id, user_id, seeds, alli_returned, usdt_returned, alli_entry_id, ledger_entry_id, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [s.id, userId, seeds, out.alli ?? '0', out.usdt ?? '0', alliEntryId, ledgerId, key],
    );
    return { repeated: false, stakeId: Number(s.id), pool: s.tree, seedsLeft: left, ...(await answer(seeds, currency, units)) };
  }, ISOLATION);
  if (!out.repeated) await audit(ctx.db, { actorId: userId, ip, action: 'garden.unstake', details: out });
  return out;
}

// ------------------------------------------------------------------------------------------------ picking up fruit

/**
 * Picks up the fruit: the shares already paid into the wallet since the last pick-up, now shown to the member. No money
 * moves. One stake, or all of them.
 */
export async function pickUp(ctx, userId, { stakeId = null } = {}) {
  return withTx(ctx.db, async (conn) => {
    const u = await getMember(conn, userId);
    const [rows] = await conn.query(
      `SELECT id, tree, unpicked, unpicked_sales FROM garden_stakes WHERE user_id = ? AND unpicked > 0 ${stakeId ? 'AND id = ?' : ''} FOR UPDATE`,
      stakeId ? [userId, stakeId] : [userId],
    );
    if (!rows.length) throw refuse(409, 'No fruit to pick up yet.');
    // Collecting every tree at once costs the collect-all fee in ALLI, when it really is more than one tree. One tree
    // at a time is free.
    let fee = 0n;
    let alliAfter = toUnits(u.alli_balance);
    if (!stakeId && rows.length > 1) {
      const { id: settingsId, config: cfg } = await currentSettings(conn);
      fee = toUnits(cfg.gardenCollectAllFeeAlli ?? '0');
      if (fee > 0n) {
        if (alliAfter < fee) throw refuse(402, `Collecting every tree at once costs ${fmt(fee)} ALLI, and you have ${fmt(alliAfter)} ALLI. Pick up one tree at a time for free.`);
        alliAfter -= fee;
        await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(alliAfter), userId]);
        await conn.query(
          `INSERT INTO alli_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'garden_collect_fee', ?, ?, ?)`,
          [userId, fromUnits(-fee), fromUnits(alliAfter), settingsId],
        );
      }
    }
    let total = 0n;
    let sales = 0;
    const trees = rows.map((r) => {
      total += toUnits(r.unpicked);
      sales = Math.max(sales, r.unpicked_sales);
      return { stakeId: Number(r.id), pool: r.tree, amount: fromUnits(toUnits(r.unpicked)) };
    });
    await conn.query(`UPDATE garden_stakes SET unpicked = 0, unpicked_sales = 0 WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map((r) => r.id));
    await conn.query('INSERT INTO garden_picks (stake_id, user_id, amount, sales, fee_alli) VALUES (?, ?, ?, ?, ?)', [stakeId, userId, fromUnits(total), sales, fromUnits(fee)]);
    const [[b]] = await conn.query('SELECT available FROM balances WHERE user_id = ?', [userId]);
    return { amount: fromUnits(total), sales, trees, balance: fromUnits(toUnits(b.available)), feeAlli: fromUnits(fee), alliBalance: fromUnits(alliAfter) };
  });
}

// ------------------------------------------------------------------------------------------------ play layer

/** Morning dew, the one daily activity at launch. The first one grows every seed the member owns. No money moves. */
export async function morningDew(ctx, userId, { now = new Date() } = {}) {
  return withTx(ctx.db, async (conn) => {
    const day = now.toISOString().slice(0, 10);
    const [res] = await conn.query('INSERT IGNORE INTO garden_activity_plays (user_id, activity, day) VALUES (?, ?, ?)', [userId, 'morning-dew', day]);
    const [g] = await conn.query("UPDATE garden_stakes SET grown_at = ? WHERE user_id = ? AND status = 'active' AND grown_at IS NULL", [now, userId]);
    return { playedToday: res.affectedRows === 0, grown: g.affectedRows };
  });
}

// ------------------------------------------------------------------------------------------------ the member's view

/** What `GET /api/me/garden` returns: the five pools, the member's place in each, and their stakes. */
export async function gardenView(db, userId, { now = new Date() } = {}) {
  const { config: cfg } = await currentSettings(db);
  const pools = gardenPoolsOf(cfg);
  const [[u]] = await db.query('SELECT alli_balance, membership_expires_at FROM users WHERE id = ?', [userId]);
  const [poolRows] = await db.query('SELECT pool, seeds_staked FROM garden_pools');
  const staked = Object.fromEntries(poolRows.map((r) => [r.pool, Number(r.seeds_staked)]));
  const [stakes] = await db.query(
    "SELECT * FROM garden_stakes WHERE user_id = ? AND status IN ('active','sold','pending_approval') ORDER BY id DESC", [userId],
  );
  const price = toUnits(cfg.membershipPrice);
  const split = saleSplit(cfg, price);
  const member = isActiveMember({ membership_expires_at: u?.membership_expires_at }, now);
  const alliPrice = toUnits(cfg.alliPriceUsdt);

  const [wl] = await db.query('SELECT pool FROM garden_whitelist WHERE user_id = ?', [userId]);
  const whitelisted = new Set(wl.map((r) => r.pool));
  const view = GARDEN_POOLS.map((key) => {
    const p = pools[key];
    const mine = stakes.filter((s) => s.tree === key && s.status === 'active').reduce((n, s) => n + s.trees, 0);
    const per = split.pools[key];
    const access = accessOf(p);
    const oneBack = returnsFor(p, cfg, 1);
    const open = cfg.gardenEnabled && p.active && (!needsAlliPrice(p) || alliPrice > 0n);
    const allowed = p.memberStaking && (!p.whitelistOnly || whitelisted.has(key)) && (!p.requireMembership || member);
    return {
      pool: key, name: GARDEN_POOL_NAMES[key], currency: p.seedCurrency, access, open,
      whitelistOnly: p.whitelistOnly, requireMembership: p.requireMembership, whitelisted: whitelisted.has(key),
      canStake: open && allowed,
      // What one new seed comes out as after the lock, and the terms to send back with a purchase.
      returnCurrency: p.returnCurrency, returnPerSeed: oneBack ? fromUnits(oneBack.units) : null, terms: termsOf(p, cfg),
      seedSize: p.seedSize, capSeeds: p.capSeeds, seedsStaked: staked[key] ?? 0, room: Math.max(0, p.capSeeds - (staked[key] ?? 0)),
      pctOfSale: p.pctOfSale, perMembership: fromUnits(per.amount), perSeedPerMembership: fromUnits(per.perSeed),
      mySeeds: mine, myShare: p.capSeeds ? mine / p.capSeeds : 0, myPerMembership: fromUnits(per.perSeed * BigInt(mine)),
    };
  });
  const groves = stakes.map((s) => ({
    id: Number(s.id), pool: s.tree, seeds: s.trees, status: s.status, source: s.source,
    stage: s.grown_at ? 'tree' : 'seed', plantedAt: s.planted_at, lockUntil: s.lock_until,
    canUnstake: s.status === 'active' && !!s.lock_until && new Date(s.lock_until) <= now,
    alliReturned: s.alli_returned_on_sale === null ? null : fromUnits(toUnits(s.alli_returned_on_sale)),
    returnCurrency: s.return_currency, returned: heldBy(s) === null ? null : fromUnits(toUnits(heldBy(s))),
    note: s.note,
    // Fruit are counted, not valued: the amount is shown when it is picked up (it is already in the wallet).
    fruit: s.unpicked_sales, pickedTotal: fromUnits(toUnits(s.earned_total) - toUnits(s.unpicked)),
  }));
  const active = stakes.filter((s) => s.status === 'active');
  return {
    enabled: cfg.gardenEnabled,
    lockMonths: cfg.gardenLockMonths,
    rewardDecimals: cfg.gardenRewardDecimals ?? 6,
    membershipPrice: cfg.membershipPrice,
    alliPriceUsdt: cfg.alliPriceUsdt,
    alliBalance: fromUnits(toUnits(u?.alli_balance ?? '0')),
    // The in-app USDT that seeds sold for USDT are paid from (what top-ups credit), not the wallet address on-chain.
    usdtBalance: fromUnits(toUnits(await balanceOf(db, userId))),
    activeMember: member,
    collectAllFeeAlli: cfg.gardenCollectAllFeeAlli ?? '0',
    referralVisible: cfg.gardenReferralVisible !== false,
    ownerView: cfg.gardenOwnerView === 'tree' ? 'tree' : 'report',
    pools: view,
    groves,
    portfolio: {
      seeds: active.reduce((n, s) => n + s.trees, 0),
      alliStaked: fromUnits(active.filter((s) => s.price_currency === 'ALLI').reduce((n, s) => n + toUnits(s.alli_returned_on_sale ?? '0'), 0n)),
      // Held by seeds bought with USDT, in any pool. With alliStaked it adds up to all the ALLI their seeds return.
      usdtTreeAlli: fromUnits(active.filter((s) => s.price_currency === 'USDT').reduce((n, s) => n + toUnits(s.alli_returned_on_sale ?? '0'), 0n)),
      usdtReturned: fromUnits(active.reduce((n, s) => n + toUnits(s.usdt_returned_on_sale ?? '0'), 0n)),
      fruitReady: stakes.reduce((n, s) => n + (toUnits(s.unpicked) > 0n ? 1 : 0), 0),
      pickedTotal: fromUnits(stakes.reduce((n, s) => n + toUnits(s.earned_total) - toUnits(s.unpicked), 0n)),
      perMembership: fromUnits(GARDEN_POOLS.reduce((n, key) => n + split.pools[key].perSeed * BigInt(view.find((v) => v.pool === key).mySeeds), 0n)),
    },
  };
}

/** The Statement view: the member's pick-ups, newest first. */
export async function picksHistory(db, userId, { cursor = null, limit = 50 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const [rows] = await db.query(
    `SELECT p.id, p.stake_id, p.amount, p.sales, p.created_at, s.tree FROM garden_picks p LEFT JOIN garden_stakes s ON s.id = p.stake_id
      WHERE p.user_id = ? ${cursor ? 'AND p.id < ?' : ''} ORDER BY p.id DESC LIMIT ?`,
    cursor ? [userId, Number(cursor), n + 1] : [userId, n + 1],
  );
  const items = rows.slice(0, n).map((r) => ({
    id: Number(r.id), stakeId: r.stake_id === null ? null : Number(r.stake_id), pool: r.tree ?? null, amount: fromUnits(toUnits(r.amount)), sales: r.sales, createdAt: r.created_at,
  }));
  return { items, nextCursor: rows.length > n ? items.at(-1).id : null };
}

// ------------------------------------------------------------------------------------------------ staff views

const TREE_SORTS = {
  planted: 'COALESCE(s.planted_at, s.created_at)', member: "COALESCE(NULLIF(u.username, ''), u.email)", pool: 's.tree', seeds: 's.trees',
  returns: ['s.return_currency', "IF(s.return_currency = 'USDT', s.usdt_returned_on_sale, s.alli_returned_on_sale)"],
  earned: 's.earned_total', locked: 's.lock_until', otc: "NULLIF(s.otc_ref, '')", status: 's.status',
};

export async function adminTrees(db, { status = null, tree = null, q = null, sort = '', page = 1, pageSize = 50 } = {}) {
  const where = ['1=1'];
  const args = [];
  if (status) { where.push('s.status = ?'); args.push(status); }
  if (tree) { where.push('s.tree = ?'); args.push(tree); }
  if (q) { const like = `%${String(q).replace(/[%_\\]/g, '\\$&')}%`; where.push('(u.email LIKE ? OR u.username LIKE ? OR s.otc_ref LIKE ?)'); args.push(like, like, like); }
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM garden_stakes s JOIN users u ON u.id = s.user_id WHERE ${where.join(' AND ')}`, args);
  const [rows] = await db.query(
    `SELECT s.*, u.email, u.username, pb.email AS planted_by_email, ab.email AS approved_by_email
       FROM garden_stakes s JOIN users u ON u.id = s.user_id LEFT JOIN users pb ON pb.id = s.planted_by LEFT JOIN users ab ON ab.id = s.approved_by
      WHERE ${where.join(' AND ')} ORDER BY ${orderBy(sort, TREE_SORTS, { id: 's.id', fallback: 's.id DESC' })} LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map((s) => ({ ...s, per_tree: heldBy(s) === null ? null : fromUnits(toUnits(heldBy(s)) / BigInt(s.trees)) })), total: Number(total), page, pageSize };
}

/** Per pool: seeds staked and how full, what was paid to stakers and kept by the platform; and the buyback and team totals. */
export async function adminPools(db, { now = new Date() } = {}) {
  const { config: cfg } = await currentSettings(db);
  const pools = gardenPoolsOf(cfg);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const out = [];
  for (const key of GARDEN_POOLS) {
    const [[p]] = await db.query('SELECT * FROM garden_pools WHERE pool = ?', [key]);
    const [[s]] = await db.query(
      "SELECT COUNT(DISTINCT user_id) AS stakers, COALESCE(SUM(unpicked), 0) AS unpicked FROM garden_stakes WHERE tree = ? AND status = 'active'", [key],
    );
    const [[t]] = await db.query('SELECT COALESCE(SUM(paid), 0) AS paid, COALESCE(SUM(kept), 0) AS kept FROM garden_inflows WHERE pool = ? AND created_at >= ?', [key, dayStart]);
    const [inflows] = await db.query('SELECT id, purchase_id, rain, per_seed, seeds, paid, kept, created_at FROM garden_inflows WHERE pool = ? ORDER BY id DESC LIMIT 50', [key]);
    out.push({
      pool: key, name: GARDEN_POOL_NAMES[key], active: pools[key].active, capSeeds: pools[key].capSeeds, seedSize: pools[key].seedSize, seedCurrency: pools[key].seedCurrency,
      seedsStaked: Number(p.seeds_staked), filled: Number(p.seeds_staked) / pools[key].capSeeds, stakers: Number(s.stakers),
      poolTotal: fromUnits(toUnits(p.rain_total)), paidTotal: fromUnits(toUnits(p.paid_total)), keptTotal: fromUnits(toUnits(p.kept_total)),
      paidToday: fromUnits(toUnits(t.paid)), keptToday: fromUnits(toUnits(t.kept)),
      notPickedUp: fromUnits(toUnits(s.unpicked)), inflows,
    });
  }
  const [alloc] = await db.query('SELECT bucket, COALESCE(SUM(amount), 0) AS total FROM garden_allocations GROUP BY bucket');
  const allocations = { buyback: '0', team: '0' };
  for (const a of alloc) allocations[a.bucket] = fromUnits(toUnits(a.total));
  return { pools: out, allocations };
}

/** What a sale of `price` would pay each pool right now, given the commission it would pay (default: none). */
export async function dryRun(db, { price, commission = '0' }) {
  const { config: cfg } = await currentSettings(db);
  let p; let c;
  try { p = toUnits(price); c = toUnits(commission); } catch { throw new ValidationError('Enter the price and commission as numbers'); }
  if (p <= 0n || c < 0n || c > p) throw new ValidationError('The price must be more than 0, and the commission between 0 and the price');
  const split = saleSplit(cfg, p, c);
  const [rows] = await db.query('SELECT pool, seeds_staked FROM garden_pools');
  const staked = Object.fromEntries(rows.map((r) => [r.pool, BigInt(r.seeds_staked)]));
  const pools = {};
  for (const key of GARDEN_POOLS) {
    const { amount, perSeed } = split.pools[key];
    const paid = perSeed * (staked[key] ?? 0n);
    pools[key] = { amount: fromUnits(amount), perSeed: fromUnits(perSeed), paid: fromUnits(paid), kept: fromUnits(amount - paid) };
  }
  return { price: fromUnits(p), commission: fromUnits(c), enabled: cfg.gardenEnabled, pools, buyback: fromUnits(split.buyback), team: fromUnits(split.team) };
}

// ------------------------------------------------------------------------------------------------ dividend report

/**
 * A member's dividends from one pool: their seeds and share, what one membership sale pays them, totals for today, the
 * last 7 and 30 days and all time, a day-by-day series and the latest payments. The owner's pool is shown this way
 * instead of as a tree; any pool can be reported. Read from the ledger rows each sale wrote (ref_type 'garden_inflow').
 */
export async function dividendReport(db, userId, { pool = 'owner', days = 30, now = new Date() } = {}) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Unknown pool');
  const span = Math.min(Math.max(Number(days) || 30, 7), 366);
  const { config: cfg } = await currentSettings(db);
  const pc = gardenPoolsOf(cfg)[pool];
  const [stakes] = await db.query("SELECT * FROM garden_stakes WHERE user_id = ? AND tree = ? AND status IN ('active','pending_approval') ORDER BY id", [userId, pool]);
  const seeds = stakes.filter((s) => s.status === 'active').reduce((n, s) => n + s.trees, 0);
  const [[row]] = await db.query('SELECT seeds_staked FROM garden_pools WHERE pool = ?', [pool]);
  const split = saleSplit(cfg, toUnits(cfg.membershipPrice)).pools[pool];

  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const back = (d) => new Date(dayStart.getTime() - d * 86_400_000);
  const base = `FROM ledger_entries le JOIN garden_inflows i ON le.ref_type = 'garden_inflow' AND le.ref_id = i.id
                WHERE le.user_id = ? AND i.pool = ? AND le.kind = 'garden_reward'`;
  const [[t]] = await db.query(
    `SELECT COALESCE(SUM(le.amount), 0) AS all_time, COUNT(*) AS sales,
            COALESCE(SUM(CASE WHEN le.created_at >= ? THEN le.amount END), 0) AS today,
            COALESCE(SUM(CASE WHEN le.created_at >= ? THEN le.amount END), 0) AS d7,
            COALESCE(SUM(CASE WHEN le.created_at >= ? THEN le.amount END), 0) AS d30
       ${base}`,
    [dayStart, back(6), back(29), userId, pool],
  );
  const [daily] = await db.query(
    `SELECT DATE_FORMAT(le.created_at, '%Y-%m-%d') AS day, SUM(le.amount) AS amount, COUNT(*) AS sales ${base} AND le.created_at >= ? GROUP BY day ORDER BY day`,
    [userId, pool, back(span - 1)],
  );
  const byDay = new Map(daily.map((d) => [d.day, d]));
  const series = Array.from({ length: span }, (_, i) => {
    const day = back(span - 1 - i).toISOString().slice(0, 10);
    const d = byDay.get(day);
    return { day, amount: d ? fromUnits(toUnits(d.amount)) : '0', sales: d ? Number(d.sales) : 0 };
  });
  const [latest] = await db.query(
    `SELECT le.id, le.amount, le.created_at, i.purchase_id, i.per_seed ${base} ORDER BY le.id DESC LIMIT 20`,
    [userId, pool],
  );
  const sales = Number(t.sales);
  const allTime = toUnits(t.all_time);
  return {
    pool, name: GARDEN_POOL_NAMES[pool], currency: pc.seedCurrency,
    seeds, capSeeds: pc.capSeeds, share: pc.capSeeds ? seeds / pc.capSeeds : 0, seedSize: pc.seedSize,
    poolSeedsStaked: Number(row.seeds_staked), pctOfSale: pc.pctOfSale,
    perMembership: fromUnits(split.amount), myPerMembership: fromUnits(split.perSeed * BigInt(seeds)),
    totals: {
      today: fromUnits(toUnits(t.today)), last7Days: fromUnits(toUnits(t.d7)), last30Days: fromUnits(toUnits(t.d30)), allTime: fromUnits(allTime),
      sales, averagePerSale: sales ? fromUnits(allTime / BigInt(sales)) : '0',
    },
    series,
    latest: latest.map((l) => ({ id: Number(l.id), amount: fromUnits(toUnits(l.amount)), at: l.created_at, purchaseId: Number(l.purchase_id) })),
    stakes: stakes.map((s) => ({ id: Number(s.id), seeds: s.trees, status: s.status, plantedAt: s.planted_at, lockUntil: s.lock_until, alliReturned: s.alli_returned_on_sale === null ? null : fromUnits(toUnits(s.alli_returned_on_sale)) })),
  };
}

// ------------------------------------------------------------------------------------------------ whitelists

/** A pool's whitelist, newest first. */
export async function listWhitelist(db, { pool }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Unknown pool');
  const [rows] = await db.query(
    `SELECT w.user_id, w.note, w.created_at, u.email, u.username, a.email AS added_by_email,
            (SELECT COALESCE(SUM(s.trees), 0) FROM garden_stakes s WHERE s.user_id = w.user_id AND s.tree = w.pool AND s.status = 'active') AS seeds
       FROM garden_whitelist w JOIN users u ON u.id = w.user_id LEFT JOIN users a ON a.id = w.added_by
      WHERE w.pool = ? ORDER BY w.created_at DESC`,
    [pool],
  );
  return rows.map((r) => ({ userId: Number(r.user_id), email: r.email, username: r.username, note: r.note, addedAt: r.created_at, addedBy: r.added_by_email, seeds: Number(r.seeds) }));
}

/**
 * Members whose email or username contains `q` (at least 2 characters, 8 at most, exact matches first), for the staff
 * pickers: whitelist and "give seeds". With `pool`, each says whether they are already on that pool's whitelist.
 */
export async function searchMembers(db, { q, pool = null }) {
  const text = String(q ?? '').trim().replace(/^@/, '').toLowerCase();
  if (text.length < 2) return [];
  if (pool && !GARDEN_POOLS.includes(pool)) throw new ValidationError('Unknown pool');
  const like = `%${text.replace(/[%_\\]/g, '\\$&')}%`;
  const [rows] = await db.query(
    `SELECT u.id, u.email, u.username, u.suspended_at,
            ${pool ? '(SELECT 1 FROM garden_whitelist w WHERE w.pool = ? AND w.user_id = u.id) AS listed' : 'NULL AS listed'}
       FROM users u
      WHERE u.email LIKE ? OR u.username LIKE ?
      ORDER BY (LOWER(u.email) = ? OR LOWER(u.username) = ?) DESC, u.username IS NULL, u.username, u.email
      LIMIT 8`,
    [...(pool ? [pool] : []), like, like, text, text],
  );
  return rows.map((r) => ({ userId: Number(r.id), email: r.email, username: r.username, suspended: !!r.suspended_at, onWhitelist: !!r.listed }));
}

/** Puts a member on a pool's whitelist (once; adding again only updates the note). */
export async function addToWhitelist(ctx, actor, { pool, userId, note = null, ip = null }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Unknown pool');
  const [[u]] = await ctx.db.query('SELECT id, suspended_at FROM users WHERE id = ?', [userId]);
  if (!u) throw refuse(404, 'Member not found');
  const text = note ? String(note).trim().slice(0, 200) : null;
  await ctx.db.query(
    'INSERT INTO garden_whitelist (pool, user_id, note, added_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE note = VALUES(note)',
    [pool, userId, text, actor.id],
  );
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.whitelist_add', details: { pool, userId, note: text } });
  return { pool, userId, whitelisted: true };
}

/** Takes a member off a pool's whitelist. Seeds they already hold stay where they are. */
export async function removeFromWhitelist(ctx, actor, { pool, userId, ip = null }) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Unknown pool');
  const [res] = await ctx.db.query('DELETE FROM garden_whitelist WHERE pool = ? AND user_id = ?', [pool, userId]);
  if (!res.affectedRows) throw refuse(404, 'That member is not on this whitelist');
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.whitelist_remove', details: { pool, userId } });
  return { pool, userId, whitelisted: false };
}

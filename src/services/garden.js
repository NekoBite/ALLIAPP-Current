import { createHash } from 'node:crypto';
import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, levelAmount, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { isActiveMember } from './users.js';
import { notify } from './notify.js';
import { audit } from './audit.js';
import { ACC, ONE, POOLS, lockPool, owedUnits, lastInflowId, rainSplit } from './gardenPool.js';

/**
 * The Garden: plantings, picks, sell-backs and the member's view (docs/garden-design.md, section 3).
 *
 * Money rules, as everywhere on the site: USDT moves only through ledger.post, ALLI only with an alli_entries row, every
 * change locks the member's row first and then the pool's, and every request that moves money takes an idempotency key.
 * The play layer (the morning dew) never touches a money table.
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const ISOLATION = { isolation: 'READ COMMITTED' };

export function cleanKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || key.length > 64) throw new ValidationError('An Idempotency-Key header is required');
  return key;
}
const derivedKey = (key, id) => createHash('sha256').update(`${key}:${id}`).digest('hex');

const addMonths = (from, months) => {
  const d = new Date(from.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
};
const hourOf = (d) => d.toISOString().slice(0, 13).replace('T', ' ');

async function getMember(conn, userId) {
  const [[u]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!u) throw refuse(404, 'Member not found');
  if (u.suspended_at) throw refuse(403, 'This account is suspended. Contact support.');
  return u;
}

/** Makes a stake live: it counts in its pool from this moment, and shares only sales made after it. */
async function activate(conn, stake, { pool, now, lockUntil }) {
  const total = toUnits(pool.total_value) + toUnits(stake.value);
  await conn.query('UPDATE garden_pools SET total_value = ? WHERE pool = ?', [fromUnits(total), stake.tree]);
  const last = await lastInflowId(conn, stake.tree);
  await conn.query(
    `UPDATE garden_stakes SET status = 'active', planted_at = ?, lock_until = ?, acc_at_last_pick = ?, last_inflow_picked = ? WHERE id = ?`,
    [now, lockUntil, BigInt(pool.acc_per_unit).toString(), last, stake.id],
  );
}

/**
 * Garden referral commission, paid in the planting's own transaction up the sponsor chain, at each sponsor's own position
 * (no roll-up). Cherry pays USDT through the ledger; a staff-planted Mango pays ALLI, and only percent levels apply to it
 * (a fixed level is an amount of USDT per tree). `base` is the price: USDT for a Cherry, ALLI for a Mango.
 */
async function payGardenCommission(conn, { stake, buyer, cfg, settingsId, now }) {
  const gc = cfg.gardenCommission;
  if (!gc.levels.length) return [];
  const cherry = stake.tree === 'cherry';
  if (!cherry && !gc.onStaffPlantings) return [];
  const base = toUnits(cherry ? stake.usdt_paid : stake.alli_paid);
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
      else if (cherry) amount = toUnits(level.value) * BigInt(stake.trees);
      if (amount > 0n) {
        let ledgerId = null;
        let alliId = null;
        if (cherry) {
          ledgerId = await post(conn, { userId: sponsor.id, amount, kind: 'garden_commission', refType: 'garden_stake', refId: stake.id });
        } else {
          const after = toUnits(sponsor.alli_balance) + amount;
          await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), sponsor.id]);
          const [r] = await conn.query(
            `INSERT INTO alli_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'garden_commission', ?, ?, ?)`,
            [sponsor.id, fromUnits(amount), fromUnits(after), settingsId],
          );
          alliId = Number(r.insertId);
        }
        await conn.query(
          `INSERT INTO garden_commissions (stake_id, sponsor_id, generation, rule, currency, amount, ledger_entry_id, alli_entry_id, settings_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [stake.id, sponsor.id, position, `${level.type}:${level.value}`, cherry ? 'USDT' : 'ALLI', fromUnits(amount), ledgerId, alliId, settingsId],
        );
        paid.push({ generation: position, userId: sponsor.id, amount: fromUnits(amount), currency: cherry ? 'USDT' : 'ALLI' });
        await notify(conn, sponsor.id, {
          kind: 'commission', title: `You earned ${fromUnits(amount)} ${cherry ? 'USDT' : 'ALLI'}`,
          body: `A member of your team (Gen ${position}) planted ${stake.trees} Garden tree${stake.trees === 1 ? '' : 's'}. ${fromUnits(amount)} ${cherry ? 'USDT' : 'ALLI'} commission is in your balance.`,
          link: '/garden', cta: 'See your team', email: false,
        });
      }
    }
    sponsorId = sponsor.sponsor_id;
  }
  return paid;
}

// ------------------------------------------------------------------------------------------------ planting

/** A member plants Cherry trees from their USDT balance. */
export async function plantCherries(ctx, userId, { trees, idempotencyKey, ip = null, now = new Date() }) {
  if (!Number.isInteger(trees) || trees < 1 || trees > 100000) throw new ValidationError('Choose how many trees to plant (a whole number)');
  const key = cleanKey(idempotencyKey);
  const result = await withTx(ctx.db, async (conn) => {
    const buyer = await getMember(conn, userId);
    const [[dupe]] = await conn.query('SELECT * FROM garden_stakes WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) return { repeated: true, stake: dupe };

    const { id: settingsId, config: cfg } = await currentSettings(conn);
    if (!cfg.gardenEnabled || !cfg.gardenPools.cherry.active) throw refuse(403, 'Planting Cherry trees is not open yet.');
    const alliPrice = toUnits(cfg.alliPriceUsdt);
    if (alliPrice <= 0n) throw refuse(403, 'Planting is closed until the ALLI price is set.');
    const max = cfg.gardenPools.cherry.maxTreesPerMember;
    if (max > 0) {
      const [[have]] = await conn.query(
        "SELECT COALESCE(SUM(trees), 0) AS n FROM garden_stakes WHERE user_id = ? AND tree = 'cherry' AND status = 'active'", [userId],
      );
      if (Number(have.n) + trees > max) throw new ValidationError(`You can hold up to ${max} Cherry trees (${Math.max(0, max - Number(have.n))} left)`);
    }

    const price = toUnits(cfg.gardenTreePrices.cherry);
    const value = price * BigInt(trees);
    const alliReturned = (value * ONE) / alliPrice;
    const lockUntil = addMonths(now, cfg.gardenLockMonths);
    const pool = await lockPool(conn, 'cherry');
    const [ins] = await conn.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, price_per_tree, price_currency, value, usdt_paid, alli_price_at_plant, alli_returned_on_sale,
                                  status, source, settings_version, idempotency_key, planted_by)
       VALUES (?, 'cherry', ?, ?, 'USDT', ?, ?, ?, ?, 'pending_approval', 'self', ?, ?, ?)`,
      [userId, trees, fromUnits(price), fromUnits(value), fromUnits(value), fromUnits(alliPrice), fromUnits(alliReturned), settingsId, key, userId],
    );
    const stakeId = Number(ins.insertId);
    await post(conn, { userId, amount: -value, kind: 'garden_plant', refType: 'garden_stake', refId: stakeId });
    const stake = { id: stakeId, tree: 'cherry', trees, value: fromUnits(value), usdt_paid: fromUnits(value) };
    await activate(conn, stake, { pool, now, lockUntil });
    const commissions = await payGardenCommission(conn, { stake, buyer, cfg, settingsId, now });
    await notify(conn, userId, {
      kind: 'garden', title: `${trees} Cherry tree${trees === 1 ? '' : 's'} planted`,
      body: `You planted ${trees} Cherry tree${trees === 1 ? '' : 's'} for ${fromUnits(value)} USDT. They are locked until ${lockUntil.toISOString().slice(0, 10)}, when you can sell them back for ${fromUnits(alliReturned)} ALLI.`,
      link: '/garden', cta: 'Open your Garden',
    });
    return { repeated: false, stakeId, trees, usdtPaid: fromUnits(value), alliReturnedOnSale: fromUnits(alliReturned), lockUntil, commissions };
  }, ISOLATION);
  if (result.repeated) {
    const s = result.stake;
    return { repeated: true, stakeId: Number(s.id), trees: s.trees, usdtPaid: fromUnits(toUnits(s.usdt_paid)), alliReturnedOnSale: fromUnits(toUnits(s.alli_returned_on_sale)), lockUntil: s.lock_until };
  }
  await audit(ctx.db, { actorId: userId, ip, action: 'garden.plant_cherry', details: { stakeId: result.stakeId, trees, usdtPaid: result.usdtPaid } });
  return result;
}

/**
 * Staff plant Mango trees for a member who bought ALLI OTC, outside the app. With `gardenPlantApproval` on the planting
 * waits for a second staff member; the ALLI held and the tree's USDT weight are fixed when it goes live.
 */
export async function plantMango(ctx, actor, { userId, trees, lockUntil = null, otcRef, reason, note = null, ip = null, now = new Date() }) {
  if (!Number.isInteger(trees) || trees < 1 || trees > 1000000) throw new ValidationError('Enter the number of trees (a whole number)');
  const ref = String(otcRef ?? '').trim().slice(0, 120);
  const why = String(reason ?? '').trim().slice(0, 500);
  if (!ref) throw new ValidationError('Enter the OTC reference (deal number or payment reference)');
  if (!why) throw new ValidationError('Enter a reason for the audit log');
  let lock = null;
  if (lockUntil) {
    lock = new Date(lockUntil);
    if (Number.isNaN(lock.getTime()) || lock <= now) throw new ValidationError('The lock end date must be in the future');
  }
  const out = await withTx(ctx.db, async (conn) => {
    const [[member]] = await conn.query('SELECT id, suspended_at FROM users WHERE id = ?', [userId]);
    if (!member) throw refuse(404, 'Member not found');
    if (member.suspended_at) throw new ValidationError('That member is suspended');
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    if (toUnits(cfg.alliPriceUsdt) <= 0n) throw new ValidationError('Set the ALLI price before planting Mangos');
    const [ins] = await conn.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, price_currency, status, source, otc_ref, reason, note, lock_until, planted_by, settings_version)
       VALUES (?, 'mango', ?, 'ALLI', 'pending_approval', 'staff_otc', ?, ?, ?, ?, ?, ?)`,
      [userId, trees, ref, why, note ? String(note).slice(0, 500) : null, lock, actor.id, settingsId],
    );
    const id = Number(ins.insertId);
    return { id, needsApproval: cfg.gardenPlantApproval };
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.plant', details: { stakeId: out.id, userId, trees, otcRef: ref, reason: why } });
  if (!out.needsApproval) return approvePlant(ctx, actor, out.id, { ip, now, skipSeparation: true });
  return { id: out.id, status: 'pending_approval' };
}

/** A second staff member approves a staff planting: the Mango goes live and starts sharing the next sale. */
export async function approvePlant(ctx, actor, stakeId, { ip = null, now = new Date(), skipSeparation = false } = {}) {
  const out = await withTx(ctx.db, async (conn) => {
    const [[s]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
    if (!s || s.source !== 'staff_otc') throw refuse(404, 'Planting not found');
    if (s.status !== 'pending_approval') throw refuse(409, 'This planting is not waiting for approval');
    if (!skipSeparation && Number(s.planted_by) === Number(actor.id)) throw refuse(403, 'A second staff member must approve this planting');
    const buyer = await getMember(conn, s.user_id);
    const { id: settingsId, config: cfg } = await currentSettings(conn);
    const alliPrice = toUnits(cfg.alliPriceUsdt);
    if (alliPrice <= 0n) throw new ValidationError('Set the ALLI price before approving');
    const price = toUnits(cfg.gardenTreePrices.mango);
    const alliPaid = price * BigInt(s.trees);
    const value = (alliPaid * alliPrice) / ONE;
    if (value <= 0n) throw new ValidationError('That planting has no value at the current ALLI price');
    const lockUntil = s.lock_until ? new Date(s.lock_until) : addMonths(now, cfg.gardenLockMonths);
    const pool = await lockPool(conn, 'mango');
    await conn.query(
      `UPDATE garden_stakes SET price_per_tree = ?, value = ?, alli_paid = ?, alli_price_at_plant = ?, alli_returned_on_sale = ?,
              approved_by = ?, settings_version = ? WHERE id = ?`,
      [fromUnits(price), fromUnits(value), fromUnits(alliPaid), fromUnits(alliPrice), fromUnits(alliPaid), actor.id, settingsId, s.id],
    );
    const stake = { ...s, tree: 'mango', value: fromUnits(value), alli_paid: fromUnits(alliPaid) };
    await activate(conn, stake, { pool, now, lockUntil });
    const commissions = await payGardenCommission(conn, { stake, buyer, cfg, settingsId, now });
    await notify(conn, s.user_id, {
      kind: 'garden', title: `${s.trees} Mango tree${s.trees === 1 ? '' : 's'} planted for you`,
      body: `${s.trees} Mango tree${s.trees === 1 ? '' : 's'} holding ${fromUnits(alliPaid)} ALLI ${s.trees === 1 ? 'was' : 'were'} planted. Locked until ${lockUntil.toISOString().slice(0, 10)}, then they can be sold back for exactly that ALLI.${s.note ? ` ${s.note}` : ''}`,
      link: '/garden', cta: 'Open your Garden',
    });
    return { id: Number(s.id), userId: s.user_id, trees: s.trees, alliHeld: fromUnits(alliPaid), usdtValue: fromUnits(value), lockUntil, commissions };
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

// ------------------------------------------------------------------------------------------------ fruit

/** The fruit still on a grove: one per UTC hour of sales. The current hour's is green and cannot be picked yet. */
async function pendingFruit(conn, stake, now) {
  const [rows] = await conn.query(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H') AS h, COUNT(*) AS n, MAX(id) AS last_id
       FROM garden_inflows WHERE pool = ? AND id > ? GROUP BY h ORDER BY last_id`,
    [stake.tree, stake.last_inflow_picked],
  );
  const current = hourOf(now);
  const ripe = rows.filter((r) => r.h < current);
  return { ripe, green: rows.length - ripe.length };
}

/** Moves one grove's picked-up-to point forward to `toInflow` and credits what that covers. Returns the amount. */
async function takePick(conn, stake, { userId, toInflow, key = null, sale = false }) {
  const [[to]] = await conn.query('SELECT acc_after FROM garden_inflows WHERE id = ?', [toInflow]);
  const amount = owedUnits(stake, to.acc_after);
  const ledgerId = amount > 0n
    ? await post(conn, { userId, amount, kind: 'garden_reward', refType: 'garden_stake', refId: stake.id })
    : null;
  await conn.query(
    'INSERT INTO garden_picks (stake_id, user_id, from_inflow, to_inflow, amount, ledger_entry_id, sale, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [stake.id, userId, stake.last_inflow_picked, toInflow, fromUnits(amount), ledgerId, sale ? 1 : 0, key],
  );
  await conn.query('UPDATE garden_stakes SET acc_at_last_pick = ?, last_inflow_picked = ? WHERE id = ?', [BigInt(to.acc_after).toString(), toInflow, stake.id]);
  await conn.query('UPDATE garden_pools SET picked_total = picked_total + CAST(? AS DECIMAL(38,18)) WHERE pool = ?', [fromUnits(amount), stake.tree]);
  stake.acc_at_last_pick = BigInt(to.acc_after).toString();
  stake.last_inflow_picked = toInflow;
  return amount;
}

/** The member's grove, locked, and its pool: the pool first, then the grove, always in this order. */
async function lockedStake(conn, userId, stakeId) {
  const [[peek]] = await conn.query('SELECT tree, status FROM garden_stakes WHERE id = ? AND user_id = ?', [stakeId, userId]);
  if (!peek || peek.status === 'pending_approval' || peek.status === 'rejected') throw refuse(404, 'Tree not found');
  const pool = await lockPool(conn, peek.tree);
  const [[stake]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [stakeId]);
  return { stake, pool };
}

/** Picks the oldest ripe fruit on one grove. Returns the amount revealed and the new USDT balance. */
export async function pickFruit(ctx, userId, stakeId, { idempotencyKey, now = new Date() }) {
  const key = cleanKey(idempotencyKey);
  return withTx(ctx.db, async (conn) => {
    await getMember(conn, userId);
    const [[dupe]] = await conn.query('SELECT amount FROM garden_picks WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) return { repeated: true, amount: fromUnits(toUnits(dupe.amount)), balance: await balanceNow(conn, userId) };
    const { stake } = await lockedStake(conn, userId, stakeId);
    if (stake.status !== 'active') throw refuse(409, 'This tree has been sold.');
    const { ripe } = await pendingFruit(conn, stake, now);
    if (!ripe.length) throw refuse(409, 'No fruit is ripe yet.');
    const amount = await takePick(conn, stake, { userId, toInflow: Number(ripe[0].last_id), key });
    return { repeated: false, amount: fromUnits(amount), balance: await balanceNow(conn, userId) };
  }, ISOLATION);
}

/** Picks everything ripe on every active grove the member owns. */
export async function pickAll(ctx, userId, { idempotencyKey, now = new Date() }) {
  const key = cleanKey(idempotencyKey);
  return withTx(ctx.db, async (conn) => {
    await getMember(conn, userId);
    const [stakes] = await conn.query("SELECT id, tree FROM garden_stakes WHERE user_id = ? AND status = 'active' ORDER BY tree, id", [userId]);
    let total = 0n;
    let picked = 0;
    let repeated = false;
    for (const row of stakes) {
      const k = derivedKey(key, row.id);
      const [[dupe]] = await conn.query('SELECT amount FROM garden_picks WHERE user_id = ? AND idempotency_key = ?', [userId, k]);
      if (dupe) { repeated = true; total += toUnits(dupe.amount); picked += 1; continue; }
      await lockPool(conn, row.tree);
      const [[stake]] = await conn.query('SELECT * FROM garden_stakes WHERE id = ? FOR UPDATE', [row.id]);
      if (stake.status !== 'active') continue;
      const { ripe } = await pendingFruit(conn, stake, now);
      if (!ripe.length) continue;
      total += await takePick(conn, stake, { userId, toInflow: Number(ripe.at(-1).last_id), key: k });
      picked += 1;
    }
    if (!picked) throw refuse(409, 'No fruit is ripe yet.');
    return { repeated, amount: fromUnits(total), groves: picked, balance: await balanceNow(conn, userId) };
  }, ISOLATION);
}

async function balanceNow(conn, userId) {
  const [[b]] = await conn.query('SELECT available FROM balances WHERE user_id = ?', [userId]);
  return fromUnits(toUnits(b.available));
}

// ------------------------------------------------------------------------------------------------ selling back

/** Sells a grove back after its lock: every fruit is picked, and ALLI is paid, the number fixed at planting. */
export async function sellBack(ctx, userId, stakeId, { idempotencyKey, ip = null, now = new Date() }) {
  const key = cleanKey(idempotencyKey);
  const out = await withTx(ctx.db, async (conn) => {
    const user = await getMember(conn, userId);
    const { stake, pool } = await lockedStake(conn, userId, stakeId);
    if (stake.status === 'sold') {
      const [[sale]] = await conn.query('SELECT * FROM garden_sales WHERE stake_id = ?', [stake.id]);
      return { repeated: true, alliReturned: fromUnits(toUnits(sale.alli_returned)), fruitPicked: fromUnits(toUnits(sale.fruit_picked)), alliBalance: fromUnits(toUnits(user.alli_balance)) };
    }
    if (stake.status !== 'active') throw refuse(409, 'This tree is not planted.');
    if (new Date(stake.lock_until) > now) throw refuse(409, `This tree is locked until ${new Date(stake.lock_until).toISOString().slice(0, 10)}.`);

    const last = await lastInflowId(conn, stake.tree);
    let fruit = 0n;
    if (last > Number(stake.last_inflow_picked)) {
      fruit = await takePick(conn, stake, { userId, toInflow: last, key: derivedKey(key, stake.id), sale: true });
    }
    const alli = toUnits(stake.alli_returned_on_sale);
    const after = toUnits(user.alli_balance) + alli;
    await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), userId]);
    const [r] = await conn.query(
      `INSERT INTO alli_entries (user_id, kind, amount, balance_after, idempotency_key, config_version_id) VALUES (?, 'garden_sellback', ?, ?, ?, ?)`,
      [userId, fromUnits(alli), fromUnits(after), key, stake.settings_version],
    );
    await conn.query('UPDATE garden_pools SET total_value = ? WHERE pool = ?', [fromUnits(toUnits(pool.total_value) - toUnits(stake.value)), stake.tree]);
    await conn.query("UPDATE garden_stakes SET status = 'sold', sold_at = ? WHERE id = ?", [now, stake.id]);
    await conn.query('INSERT INTO garden_sales (stake_id, alli_returned, fruit_picked, alli_entry_id) VALUES (?, ?, ?, ?)', [stake.id, fromUnits(alli), fromUnits(fruit), Number(r.insertId)]);
    await notify(conn, userId, {
      kind: 'garden', title: `${stake.trees} ${stake.tree === 'mango' ? 'Mango' : 'Cherry'} tree${stake.trees === 1 ? '' : 's'} sold back`,
      body: `${fromUnits(alli)} ALLI is in your ALLI balance${fruit > 0n ? `, and ${fromUnits(fruit)} USDT of fruit was added to your balance` : ''}.`,
      link: '/garden', cta: 'Open your Garden',
    });
    return { repeated: false, alliReturned: fromUnits(alli), fruitPicked: fromUnits(fruit), alliBalance: fromUnits(after), trees: stake.trees, tree: stake.tree };
  }, ISOLATION);
  if (!out.repeated) await audit(ctx.db, { actorId: userId, ip, action: 'garden.sell_back', details: { stakeId, alliReturned: out.alliReturned, fruitPicked: out.fruitPicked } });
  return out;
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

/** What `GET /api/me/garden` returns. Fruit are counted, never valued: an unpicked amount is never sent. */
export async function gardenView(db, userId, { now = new Date() } = {}) {
  const { config: cfg } = await currentSettings(db);
  const [stakes] = await db.query(
    `SELECT * FROM garden_stakes WHERE user_id = ? AND status IN ('active','sold','pending_approval') ORDER BY id DESC`, [userId],
  );
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [picked] = await db.query(
    `SELECT stake_id, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN created_at >= ? THEN amount END), 0) AS recent
       FROM garden_picks WHERE user_id = ? GROUP BY stake_id`, [since, userId],
  );
  const pickedBy = new Map(picked.map((p) => [Number(p.stake_id), p]));
  const groves = [];
  for (const s of stakes) {
    const p = pickedBy.get(Number(s.id));
    const g = {
      id: Number(s.id), tree: s.tree, trees: s.trees, status: s.status, source: s.source,
      stage: s.grown_at ? 'tree' : 'seed', plantedAt: s.planted_at, lockUntil: s.lock_until,
      canSell: s.status === 'active' && !!s.lock_until && new Date(s.lock_until) <= now,
      alliReturnedOnSale: s.alli_returned_on_sale === null ? null : fromUnits(toUnits(s.alli_returned_on_sale)),
      pricePerTree: s.price_per_tree === null ? null : fromUnits(toUnits(s.price_per_tree)), priceCurrency: s.price_currency,
      note: s.note, pickedTotal: fromUnits(toUnits(p?.total ?? 0)), picked30d: fromUnits(toUnits(p?.recent ?? 0)),
      fruit: { ripe: 0, green: 0 },
    };
    if (s.status === 'active') {
      const f = await pendingFruit(db, s, now);
      g.fruit = { ripe: f.ripe.length, green: f.green };
    }
    groves.push(g);
  }
  // The rain indicator: today's community rain against the 7-day average, as a ratio. Never the member's amount.
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [[rain]] = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN created_at >= ? THEN rain END), 0) AS today,
            COALESCE(SUM(CASE WHEN created_at < ? AND created_at >= ? THEN rain END), 0) AS week
       FROM garden_inflows WHERE created_at >= ?`,
    [dayStart, dayStart, new Date(dayStart.getTime() - 7 * 86_400_000), new Date(dayStart.getTime() - 7 * 86_400_000)],
  );
  const today = toUnits(rain.today);
  const avg = toUnits(rain.week) / 7n;
  const ratio = avg > 0n ? Number((today * 100n) / avg) / 100 : (today > 0n ? 1 : 0);
  return {
    enabled: cfg.gardenEnabled,
    cherry: {
      open: cfg.gardenEnabled && cfg.gardenPools.cherry.active && toUnits(cfg.alliPriceUsdt) > 0n,
      pricePerTree: cfg.gardenTreePrices.cherry, maxTrees: cfg.gardenPools.cherry.maxTreesPerMember,
      alliPriceUsdt: cfg.alliPriceUsdt,
      alliReturnedPerTree: toUnits(cfg.alliPriceUsdt) > 0n ? fromUnits((toUnits(cfg.gardenTreePrices.cherry) * ONE) / toUnits(cfg.alliPriceUsdt)) : null,
    },
    mango: { pricePerTree: cfg.gardenTreePrices.mango, plantedByStaff: true },
    lockMonths: cfg.gardenLockMonths,
    rain: { ratio },
    groves,
  };
}

/** The Statement view: the member's own picks, newest first. */
export async function picksHistory(db, userId, { cursor = null, limit = 50 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const [rows] = await db.query(
    `SELECT p.id, p.stake_id, p.amount, p.sale, p.created_at, s.tree, s.trees FROM garden_picks p JOIN garden_stakes s ON s.id = p.stake_id
      WHERE p.user_id = ? ${cursor ? 'AND p.id < ?' : ''} ORDER BY p.id DESC LIMIT ?`,
    cursor ? [userId, Number(cursor), n + 1] : [userId, n + 1],
  );
  const items = rows.slice(0, n).map((r) => ({
    id: Number(r.id), stakeId: Number(r.stake_id), tree: r.tree, trees: r.trees, amount: fromUnits(toUnits(r.amount)), sale: !!r.sale, createdAt: r.created_at,
  }));
  return { items, nextCursor: rows.length > n ? items.at(-1).id : null };
}

// ------------------------------------------------------------------------------------------------ staff views

export async function adminTrees(db, { status = null, tree = null, q = null, page = 1, pageSize = 50 } = {}) {
  const where = ['1=1'];
  const args = [];
  if (status) { where.push('s.status = ?'); args.push(status); }
  if (tree) { where.push('s.tree = ?'); args.push(tree); }
  if (q) { const like = `%${String(q).replace(/[%_\\]/g, '\\$&')}%`; where.push('(u.email LIKE ? OR u.username LIKE ? OR s.otc_ref LIKE ?)'); args.push(like, like, like); }
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM garden_stakes s JOIN users u ON u.id = s.user_id WHERE ${where.join(' AND ')}`, args);
  const [rows] = await db.query(
    `SELECT s.*, u.email, u.username, pb.email AS planted_by_email, ab.email AS approved_by_email
       FROM garden_stakes s JOIN users u ON u.id = s.user_id LEFT JOIN users pb ON pb.id = s.planted_by LEFT JOIN users ab ON ab.id = s.approved_by
      WHERE ${where.join(' AND ')} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  return { rows, total: Number(total), page, pageSize };
}

/** Per pool: what is staked, what rain was booked, what was picked, and what is owed to members but not yet picked. */
export async function adminPools(db, { now = new Date() } = {}) {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const out = [];
  for (const pool of POOLS) {
    const [[p]] = await db.query('SELECT * FROM garden_pools WHERE pool = ?', [pool]);
    const [stakes] = await db.query("SELECT * FROM garden_stakes WHERE tree = ? AND status = 'active'", [pool]);
    let owed = 0n;
    for (const s of stakes) owed += owedUnits(s, p.acc_per_unit);
    const rainTotal = toUnits(p.rain_total);
    const pickedTotal = toUnits(p.picked_total);
    const [[t]] = await db.query('SELECT COALESCE(SUM(rain), 0) AS rain FROM garden_inflows WHERE pool = ? AND created_at >= ?', [pool, dayStart]);
    const [inflows] = await db.query('SELECT id, purchase_id, profit, rain, created_at FROM garden_inflows WHERE pool = ? ORDER BY id DESC LIMIT 50', [pool]);
    out.push({
      pool, groves: stakes.length, trees: stakes.reduce((n, s) => n + s.trees, 0), totalValue: fromUnits(toUnits(p.total_value)),
      accPerUnit: String(p.acc_per_unit), rainTotal: fromUnits(rainTotal), pickedTotal: fromUnits(pickedTotal),
      unpickedOwed: fromUnits(owed), dust: fromUnits(rainTotal - pickedTotal - owed), rainToday: fromUnits(toUnits(t.rain)), inflows,
    });
  }
  return out;
}

/** What a sale of `price` would add to each pool right now, given the commission it would pay (default: none). */
export async function dryRun(db, { price, commission = '0' }) {
  const { config: cfg } = await currentSettings(db);
  let p; let c;
  try { p = toUnits(price); c = toUnits(commission); } catch { throw new ValidationError('Enter the price and commission as numbers'); }
  if (p <= 0n || c < 0n || c > p) throw new ValidationError('The price must be more than 0, and the commission between 0 and the price');
  const { profit, rain, pools } = rainSplit(cfg, p, c);
  const out = { price: fromUnits(p), commission: fromUnits(c), profit: fromUnits(profit), rain: fromUnits(rain), gardenShare: cfg.gardenShare, pools: {} };
  for (const pool of POOLS) {
    const [[row]] = await db.query('SELECT total_value FROM garden_pools WHERE pool = ?', [pool]);
    const total = toUnits(row.total_value);
    out.pools[pool] = {
      rain: fromUnits(pools[pool]), totalValue: fromUnits(total),
      perUsdtOfTrees: total > 0n ? fromUnits((pools[pool] * ONE) / total) : null,
      booked: total > 0n && (pools[pool] * ACC) / total > 0n,
    };
  }
  return out;
}

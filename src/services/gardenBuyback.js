import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, gardenPoolsOf, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { notify } from './notify.js';
import { audit } from './audit.js';
import { GARDEN_POOLS, lockPool } from './gardenPool.js';

/**
 * Buying seeds back (docs/project-spec.md, GAR-20). The members agreed to it as a community, so nobody accepts one by
 * one: staff tell the holders, then refund them. Two steps on purpose, both done by one staff member:
 *
 *   1. noticeBuyback: lists the stakes and tells their owners. No money moves.
 *   2. refundBuyback: gives each owner back what they paid for the seeds they still have, in the currency they paid, and
 *      ends those stakes, locked or not. All of them or none: one transaction.
 *
 * Fruit already paid stays with the member, and referral commission stays with the sponsors. Seeds staff gave
 * (`staff_otc`) are never part of it: nothing was paid for them here, so there is nothing to give back.
 */

/** The tree members know each pool by. */
const TREE = { members: 'Apple', public: 'Orange', investors: 'Mango', owner: 'Diamond', usdt: 'Cherry' };
const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const fmt = (units) => Number(fromUnits(units)).toLocaleString('en-US', { maximumFractionDigits: 6 });
const trees = (n) => `${n.toLocaleString('en-US')} tree${n === 1 ? '' : 's'}`;

/** What the owner paid for the seeds still in a stake (taking some out lowers it in proportion). */
const paidFor = (s) => (s.price_currency === 'USDT'
  ? { currency: 'USDT', units: toUnits(s.usdt_paid ?? '0') }
  : { currency: 'ALLI', units: toUnits(s.alli_paid ?? '0') });

/** Adds stakes up per member, and in total. */
function summarise(stakes) {
  const members = new Map();
  const total = { members: 0, trees: 0, usdt: 0n, alli: 0n };
  for (const s of stakes) {
    const id = Number(s.user_id);
    if (!members.has(id)) members.set(id, { userId: id, email: s.email, username: s.username, trees: 0, usdt: 0n, alli: 0n, keepUsdt: 0n, keepAlli: 0n, lockUntil: null });
    const m = members.get(id);
    const { currency, units } = paidFor(s);
    const k = currency === 'USDT' ? 'usdt' : 'alli';
    m.trees += s.trees; m[k] += units;
    m.keepUsdt += toUnits(s.usdt_returned_on_sale ?? '0'); m.keepAlli += toUnits(s.alli_returned_on_sale ?? '0');
    if (!m.lockUntil || new Date(s.lock_until) > new Date(m.lockUntil)) m.lockUntil = s.lock_until;
    total.trees += s.trees; total[k] += units;
  }
  total.members = members.size;
  return { members: [...members.values()], total };
}
const refundText = (x) => [x.usdt > 0n ? `${fmt(x.usdt)} USDT` : '', x.alli > 0n ? `${fmt(x.alli)} ALLI` : ''].filter(Boolean).join(' and ');
const shown = ({ members, total }) => ({
  members: members.map((m) => ({ ...m, usdt: fromUnits(m.usdt), alli: fromUnits(m.alli), keepUsdt: fromUnits(m.keepUsdt), keepAlli: fromUnits(m.keepAlli) })),
  total: { ...total, usdt: fromUnits(total.usdt), alli: fromUnits(total.alli) },
});

/** Stakes of a pool that can be bought back and are not already in a buy-back waiting for its refund. */
const ELIGIBLE = `FROM garden_stakes s JOIN users u ON u.id = s.user_id
  WHERE s.tree = ? AND s.status = 'active' AND s.source = 'self'
    AND NOT EXISTS (SELECT 1 FROM garden_buyback_stakes bs JOIN garden_buybacks b ON b.id = bs.buyback_id WHERE bs.stake_id = s.id AND b.status = 'noticed')`;

function poolOf(pool) {
  if (!GARDEN_POOLS.includes(pool)) throw new ValidationError('Choose a pool');
  return pool;
}

/** Who would be refunded, and how much, if a pool were bought back now. */
export async function previewBuyback(db, { pool }) {
  poolOf(pool);
  const [stakes] = await db.query(`SELECT s.*, u.email, u.username ${ELIGIBLE} ORDER BY s.user_id, s.id`, [pool]);
  const [[given]] = await db.query("SELECT COALESCE(SUM(trees), 0) AS trees, COUNT(DISTINCT user_id) AS members FROM garden_stakes WHERE tree = ? AND status = 'active' AND source <> 'self'", [pool]);
  const { config } = await currentSettings(db);
  return { pool, open: !!(config.gardenEnabled && gardenPoolsOf(config)[pool].active), ...shown(summarise(stakes)), staffGiven: { trees: Number(given.trees), members: Number(given.members) } };
}

const fill = (text, m) => text.replaceAll('{trees}', trees(m.trees)).replaceAll('{refund}', refundText(m));

/** Tells the holders their seeds will be bought back. `userIds` limits it to some of them; left out, it is all of them. */
export async function noticeBuyback(ctx, actor, { pool, userIds = null, title, body, reason, ip = null }) {
  poolOf(pool);
  const t = String(title ?? '').trim();
  const b = String(body ?? '').trim();
  const why = String(reason ?? '').trim();
  if (!t || t.length > 160) throw new ValidationError('Enter a title for the notice (up to 160 characters)');
  if (!b || b.length > 1500) throw new ValidationError('Enter the notice (up to 1,500 characters)');
  if (!why || why.length > 500) throw new ValidationError('Enter why, and where the members agreed to it (up to 500 characters)');
  let only = null;
  if (userIds !== null && userIds !== undefined) {
    if (!Array.isArray(userIds) || !userIds.length) throw new ValidationError('Choose at least one member');
    only = new Set(userIds.map(Number));
  }
  const out = await withTx(ctx.db, async (conn) => {
    await lockPool(conn, pool); // two notices at once cannot both list a stake
    const [all] = await conn.query(`SELECT s.*, u.email, u.username ${ELIGIBLE} ORDER BY s.user_id, s.id`, [pool]);
    const stakes = only ? all.filter((s) => only.has(Number(s.user_id))) : all;
    const { members, total } = summarise(stakes);
    if (only && members.length !== only.size) throw refuse(409, 'The holders of this pool have just changed. Load the page again.');
    if (!stakes.length) throw refuse(409, 'Nobody holds trees here that can be bought back.');
    const [ins] = await conn.query('INSERT INTO garden_buybacks (pool, reason, notice_title, notice_body, created_by) VALUES (?, ?, ?, ?, ?)', [pool, why, t, b, actor.id]);
    const id = Number(ins.insertId);
    await conn.query('INSERT INTO garden_buyback_stakes (buyback_id, stake_id, user_id) VALUES ?', [stakes.map((s) => [id, s.id, s.user_id])]);
    for (const m of members) await notify(conn, m.userId, { kind: 'garden', title: fill(t, m), body: fill(b, m), link: '/garden', cta: 'Open your Garden' });
    return { id, pool, status: 'noticed', ...shown({ members: [], total }).total };
  }, { isolation: 'READ COMMITTED' });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.buyback_notice', details: { ...out, reason: why } });
  return out;
}

const stakesOf = (conn, id, lock = '') => conn.query(
  `SELECT s.*, u.email, u.username FROM garden_buyback_stakes bs JOIN garden_stakes s ON s.id = bs.stake_id JOIN users u ON u.id = s.user_id
    WHERE bs.buyback_id = ? AND s.status = 'active' ORDER BY s.user_id, s.id ${lock}`, [id],
).then(([rows]) => rows);

async function openBuyback(conn, id) {
  const [[peek]] = await conn.query('SELECT pool FROM garden_buybacks WHERE id = ?', [id]);
  if (!peek) throw refuse(404, 'Buy-back not found');
  await lockPool(conn, peek.pool); // the pool, then members, then balances: see gardenPool.js
  const [[b]] = await conn.query('SELECT * FROM garden_buybacks WHERE id = ? FOR UPDATE', [id]);
  if (b.status !== 'noticed') throw refuse(409, b.status === 'refunded' ? 'This buy-back has already been refunded.' : 'This buy-back was cancelled.');
  return b;
}

/**
 * Refunds a buy-back whose notice went out. `expected` is what the staff member saw and confirmed ({ trees, usdt, alli }):
 * if a member took seeds out in the meantime it no longer matches, nothing is paid, and they confirm the new figures.
 */
export async function refundBuyback(ctx, actor, id, { expected, ip = null, now = new Date() }) {
  const out = await withTx(ctx.db, async (conn) => {
    const b = await openBuyback(conn, id);
    // Members in one order, before their stakes and balances.
    await conn.query('SELECT id FROM users WHERE id IN (SELECT user_id FROM garden_buyback_stakes WHERE buyback_id = ?) ORDER BY id FOR UPDATE', [id]);
    const stakes = await stakesOf(conn, id, 'FOR UPDATE');
    const { members, total } = summarise(stakes);
    if (!stakes.length) throw refuse(409, 'Nobody holds these trees any more. Cancel this buy-back.');
    let same = false;
    try { same = Number(expected.trees) === total.trees && toUnits(expected.usdt) === total.usdt && toUnits(expected.alli) === total.alli; } catch { /* missing or not numbers */ }
    if (!same) throw refuse(409, 'The amounts have changed since this page was loaded. Nothing was paid. Check the new figures and try again.');
    const { id: settingsId } = await currentSettings(conn);
    for (const s of stakes) {
      const { currency, units } = paidFor(s);
      let ledgerId = null;
      let alliId = null;
      if (currency === 'USDT') {
        ledgerId = await post(conn, { userId: s.user_id, amount: units, kind: 'garden_buyback', refType: 'garden_stake', refId: Number(s.id) });
      } else if (units > 0n) {
        const [[u]] = await conn.query('SELECT alli_balance FROM users WHERE id = ?', [s.user_id]);
        const after = fromUnits(toUnits(u.alli_balance) + units);
        await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [after, s.user_id]);
        const [e] = await conn.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'garden_buyback', ?, ?, ?)", [s.user_id, fromUnits(units), after, settingsId]);
        alliId = Number(e.insertId);
      }
      await conn.query('UPDATE garden_buyback_stakes SET trees = ?, currency = ?, amount = ?, ledger_entry_id = ?, alli_entry_id = ? WHERE buyback_id = ? AND stake_id = ?', [s.trees, currency, fromUnits(units), ledgerId, alliId, id, s.id]);
      // As when a member takes everything out: the stake holds nothing more. Its fruit can still be picked up.
      await conn.query(
        `UPDATE garden_stakes SET status = 'sold', sold_at = ?, value = IF(value IS NULL, NULL, 0), usdt_paid = IF(usdt_paid IS NULL, NULL, 0), alli_paid = IF(alli_paid IS NULL, NULL, 0),
                alli_returned_on_sale = IF(alli_returned_on_sale IS NULL, NULL, 0), usdt_returned_on_sale = IF(usdt_returned_on_sale IS NULL, NULL, 0) WHERE id = ?`,
        [now, s.id],
      );
    }
    await conn.query('UPDATE garden_pools SET seeds_staked = seeds_staked - ? WHERE pool = ?', [total.trees, b.pool]);
    for (const m of members) {
      await notify(conn, m.userId, {
        kind: 'garden', title: `Your ${TREE[b.pool]} trees were bought back`,
        body: `${trees(m.trees)} bought back. ${refundText(m)}, what you paid for ${m.trees === 1 ? 'it' : 'them'}, is now in your ALLI APP balance. Everything your trees earned stays yours.`,
        link: '/garden', cta: 'Open ALLI APP',
      });
    }
    await conn.query("UPDATE garden_buybacks SET status = 'refunded', closed_by = ?, closed_at = ? WHERE id = ?", [actor.id, now, id]);
    return { id: Number(id), pool: b.pool, status: 'refunded', ...shown({ members: [], total }).total };
  }, { isolation: 'READ COMMITTED' });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.buyback_refund', details: out });
  return out;
}

/** Calls a buy-back off before its refund, and tells the holders who were told about it. */
export async function cancelBuyback(ctx, actor, id, { ip = null, now = new Date() } = {}) {
  const out = await withTx(ctx.db, async (conn) => {
    const b = await openBuyback(conn, id);
    const { members } = summarise(await stakesOf(conn, id));
    for (const m of members) {
      await notify(conn, m.userId, {
        kind: 'garden', title: `The buy-back of your ${TREE[b.pool]} trees was cancelled`,
        body: 'Nothing changes: you keep your trees, on the same terms.', link: '/garden', cta: 'Open your Garden',
      });
    }
    await conn.query("UPDATE garden_buybacks SET status = 'cancelled', closed_by = ?, closed_at = ? WHERE id = ?", [actor.id, now, id]);
    return { id: Number(id), pool: b.pool, status: 'cancelled', members: members.length };
  }, { isolation: 'READ COMMITTED' });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'garden.buyback_cancel', details: out });
  return out;
}

/** Every buy-back, newest first: what one waiting would pay now, and what a finished one paid. */
export async function listBuybacks(db) {
  const [rows] = await db.query(
    `SELECT b.*, c.email AS created_email, d.email AS closed_email FROM garden_buybacks b
       JOIN users c ON c.id = b.created_by LEFT JOIN users d ON d.id = b.closed_by ORDER BY b.id DESC LIMIT 100`,
  );
  const out = [];
  for (const b of rows) {
    let sum;
    if (b.status === 'noticed') sum = shown(summarise(await stakesOf(db, b.id)));
    else {
      const [paid] = await db.query(
        `SELECT bs.user_id AS userId, u.email, u.username, SUM(bs.trees) AS trees, SUM(IF(bs.currency = 'USDT', bs.amount, 0)) AS usdt, SUM(IF(bs.currency = 'ALLI', bs.amount, 0)) AS alli
           FROM garden_buyback_stakes bs JOIN users u ON u.id = bs.user_id WHERE bs.buyback_id = ? AND bs.amount IS NOT NULL GROUP BY bs.user_id, u.email, u.username ORDER BY bs.user_id`, [b.id],
      );
      const members = paid.map((m) => ({ ...m, userId: Number(m.userId), trees: Number(m.trees), usdt: toUnits(m.usdt), alli: toUnits(m.alli) }));
      const total = members.reduce((n, m) => ({ members: n.members + 1, trees: n.trees + m.trees, usdt: n.usdt + m.usdt, alli: n.alli + m.alli }), { members: 0, trees: 0, usdt: 0n, alli: 0n });
      sum = { members: members.map((m) => ({ ...m, usdt: fromUnits(m.usdt), alli: fromUnits(m.alli) })), total: { ...total, usdt: fromUnits(total.usdt), alli: fromUnits(total.alli) } };
    }
    out.push({
      id: Number(b.id), pool: b.pool, status: b.status, reason: b.reason, noticeTitle: b.notice_title, noticeBody: b.notice_body,
      createdAt: b.created_at, createdBy: b.created_email, closedAt: b.closed_at, closedBy: b.closed_email, ...sum,
    });
  }
  return out;
}

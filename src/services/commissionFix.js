import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { levelAmount } from './settings.js';
import { post, InsufficientFunds } from './ledger.js';
import { notify } from './notify.js';
import { audit } from './audit.js';

const usd = (v) => Number(fromUnits(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });
const name = (u) => u.username ?? u.email ?? `#${u.id}`;
const MAX_WALK = 50;

/**
 * One-off correction for a purchase that was paid before "Roll up commission" took a lapsed sponsor's place: re-pays it the
 * way rollupCommission does for new purchases. The uplines who WERE paid on the purchase were active then (a sponsor with no
 * commission row, whose level pays something, was not); they take the levels in order, so the first one is paid the Gen 1 rate,
 * the next Gen 2, and so on. Whoever was paid more than that has the difference taken back (a cancelled commission); whoever was
 * paid less is paid the difference. It uses the levels the purchase was made under.
 *
 * Safe to run twice: once a purchase is right it finds nothing to change. Without `confirm` it only reports. It refuses a purchase
 * whose current sponsor chain no longer matches who was paid, and it never takes back more than a member still has.
 * Levels that would go to uplines further up than the purchase ever looked at are reported as `unchecked`: who was active then is
 * unknown, so they are left alone.
 *
 * Returns { purchase, plan: [{ action: 'cancel' | 'pay', generation, member, amount, done }], unchecked: [...] }.
 */
export async function fixPurchaseCommissions(db, { purchaseId, confirm = false, actorId = null }) {
  return withTx(db, async (conn) => {
    const [[p]] = await conn.query(
      `SELECT p.id, p.user_id, p.kind, p.price, p.created_at, c.config
         FROM purchases p JOIN config_versions c ON c.id = p.config_version_id WHERE p.id = ? FOR UPDATE`,
      [purchaseId],
    );
    if (!p) throw new Error(`No purchase #${purchaseId}.`);
    if (p.kind !== 'membership' && p.kind !== 'extra_runs') throw new Error(`Purchase #${purchaseId} is not a membership or extra runs.`);
    const cfg = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
    const levels = cfg.commissionLevels ?? [];
    const percentOnly = p.kind === 'extra_runs';
    const price = toUnits(p.price);
    const priceOf = (level) => (percentOnly && level.type !== 'percent' ? 0n : levelAmount(level, price));

    const [[buyer]] = await conn.query('SELECT id, username, email, sponsor_id FROM users WHERE id = ?', [p.user_id]);
    const [rows] = await conn.query('SELECT id, generation, beneficiary_id, amount, rolled_from_id FROM commissions WHERE purchase_id = ? ORDER BY id', [purchaseId]);
    const byBeneficiary = new Map();
    for (const r of rows) {
      const list = byBeneficiary.get(Number(r.beneficiary_id)) ?? [];
      list.push({ id: Number(r.id), generation: Number(r.generation), amount: toUnits(r.amount), rolledFrom: r.rolled_from_id });
      byBeneficiary.set(Number(r.beneficiary_id), list);
    }

    // Walk the sponsor chain. A sponsor with a row on this purchase was active. One without a row, whose own position pays something,
    // was not. Past what the purchase looked at, or on a level that pays nothing, it is unknown and the walk stops.
    const actives = [];
    let firstLapsed = null;
    let unknown = false;
    let sponsorId = buyer.sponsor_id;
    const seen = new Set();
    for (let position = 1; sponsorId && !seen.has(sponsorId) && position <= MAX_WALK; position++) {
      seen.add(sponsorId);
      const [[s]] = await conn.query('SELECT id, username, email, sponsor_id FROM users WHERE id = ?', [sponsorId]);
      if (!s) break;
      if (byBeneficiary.has(Number(s.id))) actives.push(s);
      else if (position <= levels.length && priceOf(levels[position - 1]) > 0n) firstLapsed ??= s;
      else { unknown = true; break; }
      sponsorId = s.sponsor_id;
    }
    // A paid beneficiary must still be on this chain, or it changed since and nothing here can be trusted.
    const onChain = new Set(actives.map((s) => Number(s.id)));
    for (const id of byBeneficiary.keys()) {
      if (!onChain.has(id)) throw new Error("The buyer's sponsor chain has changed since this purchase was made. Not safe to correct automatically.");
    }

    // The k-th active upline is owed level k.
    const plan = [];
    const ops = [];
    const takenGenerations = new Set(rows.map((r) => Number(r.generation)));
    actives.forEach((s, k) => {
      if (k >= levels.length) return;
      const target = priceOf(levels[k]);
      const mine = byBeneficiary.get(Number(s.id)) ?? [];
      const current = mine.reduce((sum, r) => sum + r.amount, 0n);
      const delta = target - current;
      if (delta < 0n) {
        const row = [...mine].sort((a, b) => b.generation - a.generation).find((r) => r.amount === -delta);
        if (!row) throw new Error(`${name(s)} was paid ${usd(current)} USDT and is owed ${usd(target)}, but no single commission equals the ${usd(-delta)} difference. Needs a manual correction.`);
        ops.push({ type: 'cancel', s, row, amount: row.amount, level: k + 1, owed: target });
        takenGenerations.delete(row.generation);
        plan.push({ action: 'cancel', generation: row.generation, member: name(s), amount: fromUnits(row.amount), done: false });
      } else if (delta > 0n) {
        ops.push({ type: 'pay', s, amount: delta, k });
      }
    });
    // Payments after cancellations, so a freed generation can be reused.
    for (const op of ops.filter((o) => o.type === 'pay')) {
      const preferred = op.k + 1;
      const generation = !takenGenerations.has(preferred) ? preferred
        : Array.from({ length: levels.length }, (_, i) => i + 1).find((g) => !takenGenerations.has(g));
      if (!generation) throw new Error('No free commission slot on this purchase. Needs a manual correction.');
      takenGenerations.add(generation);
      op.generation = generation;
      plan.push({ action: 'pay', generation, member: name(op.s), amount: fromUnits(op.amount), done: false });
    }
    const unchecked = [];
    if (unknown && actives.length < levels.length) {
      unchecked.push({ levels: levels.length - actives.length, note: 'would go to uplines further up than this purchase looked at; who was active then is unknown' });
    }

    if (confirm && ops.length) {
      for (const op of ops.filter((o) => o.type === 'cancel')) {
        try {
          await post(conn, { userId: op.s.id, amount: -op.amount, kind: 'adjustment', refType: 'commission_correction', refId: purchaseId });
        } catch (err) {
          if (err instanceof InsufficientFunds) throw new Error(`${name(op.s)} has already spent part of this commission, so it cannot be taken back. Nothing was changed.`);
          throw err;
        }
        await conn.query('DELETE FROM commissions WHERE id = ?', [op.row.id]);
        await notify(conn, op.s.id, {
          kind: 'commission', title: `A commission was corrected: −${usd(op.amount)} USDT`,
          body: `A sponsor above you was not an active member when ${buyer.username ? `@${buyer.username}` : 'a member of your team'} bought ${p.kind === 'extra_runs' ? 'extra runs' : 'a membership'}, so you take their place and are paid the Gen ${op.level} commission, ${usd(op.owed)} USDT in total, not both. ${usd(op.amount)} USDT was taken back from your balance.`,
          link: '/account/balance', cta: 'See your balance', email: true,
        });
      }
      for (const op of ops.filter((o) => o.type === 'pay')) {
        const level = levels[op.generation - 1] ?? levels[op.k];
        const ledgerId = await post(conn, { userId: op.s.id, amount: op.amount, kind: 'commission', refType: 'purchase', refId: purchaseId });
        await conn.query(
          'INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [purchaseId, op.s.id, op.generation, fromUnits(op.amount), `${level.type}:${level.value}`, firstLapsed ? firstLapsed.id : null, ledgerId],
        );
        await notify(conn, op.s.id, {
          kind: 'commission', title: `You earned ${usd(op.amount)} USDT`,
          body: `${buyer.username ? `@${buyer.username}` : 'A member of your team'} bought ${p.kind === 'extra_runs' ? 'extra runs' : 'a membership'}. A sponsor between you and them was not an active member, so you moved up: ${usd(op.amount)} USDT more commission is in your balance.`,
          link: '/referrals/run', cta: 'See your team', email: true,
        });
      }
      const [[t]] = await conn.query('SELECT COALESCE(SUM(amount),0) AS total FROM commissions WHERE purchase_id = ?', [purchaseId]);
      if (toUnits(t.total) > price) throw new Error('Commission total would exceed the price. Nothing was changed.');
      await conn.query('UPDATE purchases SET commission_total = ? WHERE id = ?', [fromUnits(toUnits(t.total)), purchaseId]);
      await audit(conn, { actorId, action: 'commission.fix', details: { purchaseId, changes: plan.map((s) => ({ action: s.action, generation: s.generation, member: s.member, amount: s.amount })) } });
      plan.forEach((s) => { s.done = true; });
    }
    return {
      purchase: { id: Number(p.id), buyer: buyer.username ?? p.user_id, kind: p.kind, price: fromUnits(price), at: p.created_at },
      plan,
      unchecked,
    };
  });
}

/** Purchases (newest first) by a member, for finding the one to correct. */
export async function purchasesOf(db, username) {
  const [rows] = await db.query(
    `SELECT p.id, p.kind, p.price, p.created_at FROM purchases p JOIN users u ON u.id = p.user_id
      WHERE u.username = ? ORDER BY p.id DESC LIMIT 20`,
    [username],
  );
  return rows;
}

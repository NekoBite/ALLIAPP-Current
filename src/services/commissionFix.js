import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { levelAmount } from './settings.js';
import { post } from './ledger.js';
import { notify } from './notify.js';
import { audit } from './audit.js';

const usd = (v) => Number(fromUnits(v)).toLocaleString('en-US', { maximumFractionDigits: 6 });

/**
 * One-off correction for a purchase made before commission rollup existed: pays the shares that were skipped because a
 * sponsor had no active membership to the nearest upline above them who WAS paid on that purchase (so they were active
 * then), the same way rollupCommission does for new purchases. Uses the commission levels the purchase was made under.
 *
 * Safe to run twice: a share that has a commission row (paid, or already rolled up) is never paid again. Without
 * `confirm` it only reports. It refuses a purchase whose current sponsor chain no longer matches who was paid.
 * A skipped share with nobody paid above it in the paid generations is reported as `unresolved` and left alone,
 * because who was active at the time cannot be known.
 *
 * Returns { purchase, plan: [{ generation, from, to, amount, rule, credited }], unresolved: [{ generation, from, amount }] }.
 */
export async function rollupPurchaseShares(db, { purchaseId, confirm = false, actorId = null }) {
  return withTx(db, async (conn) => {
    const [[p]] = await conn.query(
      `SELECT p.id, p.user_id, p.kind, p.price, p.created_at, p.config_version_id, c.config
         FROM purchases p JOIN config_versions c ON c.id = p.config_version_id WHERE p.id = ? FOR UPDATE`,
      [purchaseId],
    );
    if (!p) throw new Error(`No purchase #${purchaseId}.`);
    if (p.kind !== 'membership' && p.kind !== 'extra_runs') throw new Error(`Purchase #${purchaseId} is not a membership or extra runs.`);
    const cfg = typeof p.config === 'string' ? JSON.parse(p.config) : p.config;
    const levels = cfg.commissionLevels ?? [];
    const percentOnly = p.kind === 'extra_runs';
    const price = toUnits(p.price);

    const [[buyer]] = await conn.query('SELECT id, username, sponsor_id FROM users WHERE id = ?', [p.user_id]);
    const [rows] = await conn.query('SELECT generation, beneficiary_id, rolled_from_id FROM commissions WHERE purchase_id = ?', [purchaseId]);
    const paid = new Map(rows.map((r) => [Number(r.generation), r]));

    // The sponsor chain, one user per generation.
    const chain = [];
    let sponsorId = buyer.sponsor_id;
    while (sponsorId && chain.length < levels.length) {
      const [[s]] = await conn.query('SELECT id, username, email, sponsor_id FROM users WHERE id = ?', [sponsorId]);
      if (!s) break;
      chain.push(s);
      sponsorId = s.sponsor_id;
    }
    // Who was paid must still be who sits at that generation, or the chain was changed since and nothing is safe to assume.
    for (const [gen, row] of paid) {
      const at = chain[gen - 1];
      if (row.rolled_from_id === null && (!at || Number(at.id) !== Number(row.beneficiary_id))) {
        throw new Error(`The sponsor chain of this purchase's buyer has changed since it was made (Gen ${gen}). Not safe to correct automatically.`);
      }
    }

    const plan = [];
    const unresolved = [];
    for (let i = 0; i < levels.length && i < chain.length; i++) {
      const generation = i + 1;
      if (paid.has(generation)) continue;
      const level = levels[i];
      if (percentOnly && level.type !== 'percent') continue;
      const amount = levelAmount(level, price);
      if (amount <= 0n) continue;
      // Nearest upline above them who was paid on this purchase (an ordinary, own-generation commission).
      let to = null;
      for (let j = i + 1; j < chain.length; j++) {
        const row = paid.get(j + 1);
        if (row && row.rolled_from_id === null) { to = chain[j]; break; }
      }
      const from = chain[i];
      if (!to) { unresolved.push({ generation, from: from.username ?? from.email, amount: fromUnits(amount) }); continue; }
      plan.push({
        generation, from: from.username ?? from.email, to: to.username ?? to.email, amount: fromUnits(amount),
        rule: `${level.type}:${level.value}`, credited: false, _from: from, _to: to, _amount: amount, _level: level,
      });
    }

    if (confirm) {
      let added = 0n;
      for (const step of plan) {
        const ledgerId = await post(conn, { userId: step._to.id, amount: step._amount, kind: 'commission', refType: 'purchase', refId: purchaseId });
        await conn.query(
          'INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [purchaseId, step._to.id, step.generation, step.amount, step.rule, step._from.id, ledgerId],
        );
        await notify(conn, step._to.id, {
          kind: 'commission', title: `You earned ${usd(step._amount)} USDT`,
          body: `${buyer.username ? `@${buyer.username}` : 'A member of your team'} bought ${p.kind === 'extra_runs' ? 'extra runs' : 'a membership'}. The Gen ${step.generation} commission of ${usd(step._amount)} USDT passed up to you because ${step._from.username ? `@${step._from.username}` : 'an upline'} was not an active member. It is in your balance.`,
          link: '/referrals/run', cta: 'See your team', email: true,
        });
        step.credited = true;
        added += step._amount;
      }
      if (added > 0n) {
        const [[t]] = await conn.query('SELECT COALESCE(SUM(amount),0) AS total FROM commissions WHERE purchase_id = ?', [purchaseId]);
        if (toUnits(t.total) > price) throw new Error('Commission total would exceed the price. Nothing was changed.');
        await conn.query('UPDATE purchases SET commission_total = ? WHERE id = ?', [fromUnits(toUnits(t.total)), purchaseId]);
        await audit(conn, {
          actorId, action: 'commission.rollup_fix',
          details: { purchaseId, paid: plan.map((s) => ({ generation: s.generation, from: s.from, to: s.to, amount: s.amount })) },
        });
      }
    }
    return {
      purchase: { id: Number(p.id), buyer: buyer.username ?? p.user_id, kind: p.kind, price: fromUnits(price), at: p.created_at },
      plan: plan.map(({ generation, from, to, amount, rule, credited }) => ({ generation, from, to, amount, rule, credited })),
      unresolved,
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

import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, levelAmount } from './settings.js';
import { post } from './ledger.js';
import { isActiveMember } from './users.js';

/**
 * Buys one membership from the user's balance and pays commissions up the sponsor chain,
 * all in one transaction: either everything happens or nothing does.
 *
 * Membership time stacks (a renewal extends from the current expiry); run cycles are added.
 * A sponsor whose membership has lapsed is skipped when requireActiveMembership is on — their
 * share is not passed further up (no "compression"), it stays with the house.
 */
export async function buyMembership(db, { userId, idempotencyKey = null, now = new Date() }) {
  return withTx(db, async (conn) => {
    if (idempotencyKey) {
      const [dupe] = await conn.query(
        'SELECT id FROM purchases WHERE user_id = ? AND idempotency_key = ?', [userId, idempotencyKey],
      );
      if (dupe.length) return { purchaseId: dupe[0].id, duplicate: true };
    }

    const [[buyer]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!buyer) throw Object.assign(new Error('User not found'), { statusCode: 404 });

    const settings = await currentSettings(conn);
    const cfg = settings.config;
    const price = toUnits(cfg.membershipPrice);

    let purchaseId;
    try {
      const [res] = await conn.query(
        `INSERT INTO purchases (user_id, kind, price, commission_total, config_version_id, idempotency_key)
         VALUES (?, 'membership', ?, 0, ?, ?)`,
        [userId, fromUnits(price), settings.id, idempotencyKey],
      );
      purchaseId = Number(res.insertId);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw Object.assign(new Error('Duplicate request'), { statusCode: 409 });
      throw err;
    }

    await post(conn, { userId, amount: -price, kind: 'membership_purchase', refType: 'purchase', refId: purchaseId });

    const base = buyer.membership_expires_at && new Date(buyer.membership_expires_at) > now
      ? new Date(buyer.membership_expires_at) : now;
    const expires = new Date(base.getTime() + cfg.membershipDays * 86_400_000);
    await conn.query(
      'UPDATE users SET membership_expires_at = ?, run_cycles = run_cycles + ? WHERE id = ?',
      [expires, cfg.runCyclesPerMembership, userId],
    );

    // Walk up the tree one generation at a time.
    const paid = [];
    let total = 0n;
    let currentSponsorId = buyer.sponsor_id;
    for (let i = 0; i < cfg.commissionLevels.length && currentSponsorId; i++) {
      const generation = i + 1;
      const [[sponsor]] = await conn.query('SELECT * FROM users WHERE id = ?', [currentSponsorId]);
      if (!sponsor) break;
      const level = cfg.commissionLevels[i];
      const amount = levelAmount(level, price);
      const eligible = !cfg.requireActiveMembership || isActiveMember(sponsor, now);
      if (eligible && amount > 0n) {
        await conn.query(
          'INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule) VALUES (?, ?, ?, ?, ?)',
          [purchaseId, sponsor.id, generation, fromUnits(amount), `${level.type}:${level.value}`],
        );
        await post(conn, { userId: sponsor.id, amount, kind: 'commission', refType: 'purchase', refId: purchaseId });
        total += amount;
        paid.push({ generation, userId: sponsor.id, username: sponsor.username, amount: fromUnits(amount) });
      }
      currentSponsorId = sponsor.sponsor_id;
    }

    // Belt and braces: settings validation already forbids this.
    if (total > price) throw new Error('Commission total exceeds price');
    await conn.query('UPDATE purchases SET commission_total = ? WHERE id = ?', [fromUnits(total), purchaseId]);

    return {
      purchaseId,
      price: fromUnits(price),
      membershipExpiresAt: expires.toISOString(),
      runCyclesAdded: cfg.runCyclesPerMembership,
      commissions: paid,
    };
  });
}

import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, ValidationError } from './settings.js';
import { audit } from './audit.js';

/**
 * Star → ALLI swap. One star is worth `starValue` USDT of ALLI, at `alliPriceUsdt` USDT per ALLI, both set by staff.
 * The ALLI is held in ALLI Run (users.alli_balance, one alli_entries row per change). Members withdraw it on-chain as
 * the ALLI token through the withdrawals flow (services/withdrawals.js, currency ALLI).
 * Not USDT: no ledger entry, no commission.
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const ONE = 10n ** 18n;

/** ALLI for one star, in base units (18 decimals), or 0n when the swap cannot price it. */
export function alliPerStarUnits(config) {
  const price = toUnits(config.alliPriceUsdt);
  if (price === 0n) return 0n;
  return (toUnits(config.starValue) * ONE) / price;
}

/** What the member site shows about the swap. */
export function swapInfo(config) {
  const perStar = alliPerStarUnits(config);
  return {
    enabled: config.swapEnabled && perStar > 0n,
    starValue: config.starValue,
    alliPriceUsdt: config.alliPriceUsdt,
    alliPerStar: fromUnits(perStar),
    minStars: config.swapMinStars,
  };
}

/**
 * Swaps `stars` (whole) for ALLI. `idempotencyKey` is required: a repeated request returns the same swap.
 * Returns { stars, alli, alliPerStar, starsLeft, alliBalance, repeated }.
 */
export async function swapStars(ctx, userId, { stars, idempotencyKey, ip = null }) {
  if (!Number.isInteger(stars) || stars < 1) throw new ValidationError('Choose a whole number of stars to swap');
  const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!key || key.length > 64) throw new ValidationError('An Idempotency-Key header is required');

  const result = await withTx(ctx.db, async (conn) => {
    const [[u]] = await conn.query('SELECT id, stars, alli_balance, suspended_at FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!u) throw refuse(404, 'Member not found');

    const [[dupe]] = await conn.query('SELECT amount, stars, star_value, alli_price FROM alli_entries WHERE user_id = ? AND idempotency_key = ?', [userId, key]);
    if (dupe) {
      return {
        stars: Number(dupe.stars), alli: fromUnits(toUnits(dupe.amount)),
        alliPerStar: fromUnits((toUnits(dupe.star_value) * ONE) / toUnits(dupe.alli_price)),
        starsLeft: Number(u.stars), alliBalance: fromUnits(toUnits(u.alli_balance)), repeated: true,
      };
    }
    if (u.suspended_at) throw refuse(403, 'This account is suspended. Contact support.');

    const { id: versionId, config } = await currentSettings(conn);
    const perStar = alliPerStarUnits(config);
    if (!config.swapEnabled || perStar === 0n) throw refuse(403, 'Swapping stars for ALLI is not open yet.');
    if (stars < config.swapMinStars) throw new ValidationError(`Swap at least ${config.swapMinStars} stars`);
    const before = Number(u.stars);
    if (stars > before) throw new ValidationError(`You have ${before} stars`);

    const alli = perStar * BigInt(stars);
    const starsLeft = before - stars;
    const alliAfter = toUnits(u.alli_balance) + alli;
    await conn.query('UPDATE users SET stars = ?, alli_balance = ? WHERE id = ?', [starsLeft, fromUnits(alliAfter), userId]);
    const [se] = await conn.query(
      "INSERT INTO star_entries (user_id, kind, amount, balance_after, config_version_id) VALUES (?, 'swap', ?, ?, ?)",
      [userId, -stars, starsLeft, versionId],
    );
    await conn.query(
      `INSERT INTO alli_entries (user_id, kind, amount, balance_after, stars, star_value, alli_price, star_entry_id, idempotency_key, config_version_id)
       VALUES (?, 'swap', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, fromUnits(alli), fromUnits(alliAfter), stars, config.starValue, config.alliPriceUsdt, se.insertId, key, versionId],
    );
    return { stars, alli: fromUnits(alli), alliPerStar: fromUnits(perStar), starsLeft, alliBalance: fromUnits(alliAfter), repeated: false };
  });

  if (!result.repeated) {
    await audit(ctx.db, { actorId: userId, ip, action: 'member.swap_stars', details: { stars: result.stars, alli: result.alli, alliPerStar: result.alliPerStar } });
  }
  return result;
}

/**
 * The member's ALLI history: swaps, old-account credit, deposits and withdrawals (amounts unsigned; the kind gives the
 * direction), with the on-chain transaction of a deposit or a sent withdrawal.
 */
export async function alliHistory(db, userId, limit = 100) {
  const [rows] = await db.query(
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.stars, e.created_at, d.tx_hash AS deposit_tx, w.tx_hash AS withdrawal_tx,
            cp.username AS counterparty
       FROM alli_entries e LEFT JOIN alli_deposits d ON d.id = e.alli_deposit_id LEFT JOIN withdrawals w ON w.id = e.withdrawal_id
       LEFT JOIN transfers tr ON tr.id = e.transfer_id
       LEFT JOIN users cp ON cp.id = IF(e.kind = 'transfer_out', tr.to_user_id, tr.from_user_id)
      WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return rows.map((r) => ({
    id: r.id, kind: r.kind, amount: fromUnits(toUnits(r.amount)), balanceAfter: fromUnits(toUnits(r.balance_after)), stars: r.stars, createdAt: r.created_at,
    txHash: r.deposit_tx ?? r.withdrawal_tx ?? null, counterparty: r.counterparty ?? null,
  }));
}

/**
 * Where a member's ALLI came from, all time, as decimal strings: `stars` (swaps, and old AURA RUN credit) and
 * `deposits` (the ALLI token sent to their deposit address).
 */
export async function alliSources(db, userId) {
  const [[r]] = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('swap','legacy_import') THEN ABS(amount) END), 0) AS stars,
            COALESCE(SUM(CASE WHEN kind = 'deposit' THEN ABS(amount) END), 0) AS deposits
       FROM alli_entries WHERE user_id = ?`,
    [userId],
  );
  return { stars: fromUnits(toUnits(r.stars)), deposits: fromUnits(toUnits(r.deposits)) };
}

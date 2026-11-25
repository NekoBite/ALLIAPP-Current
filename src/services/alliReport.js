import { toUnits, fromUnits } from '../lib/money.js';

const dec = (v) => fromUnits(toUnits(v ?? 0));

/**
 * ALLI across the whole system, for the back office dashboard. All amounts are decimal strings.
 *   deposited        ALLI members deposited to their deposit addresses (all time, and in [from, to))
 *   withdrawn        ALLI sent to members' wallets (net of fee), all time and in the period; `pending` is still on its way
 *                    (waiting for review, approved, or being sent)
 *   swapped          ALLI members got for stars (and old AURA RUN credit), all time
 *   heldByMembers    the sum of every member's ALLI balance in ALLI APP: what the system owes in ALLI
 *   unswept / swept  deposited ALLI still at deposit addresses / already moved to the hot wallet
 */
export async function alliReport(db, { from, toExclusive }) {
  const [[r]] = await db.query(
    `SELECT (SELECT COALESCE(SUM(amount),0) FROM alli_deposits) AS deposited,
            (SELECT COUNT(*) FROM alli_deposits) AS depositCount,
            (SELECT COALESCE(SUM(amount),0) FROM alli_deposits WHERE created_at >= ? AND created_at < ?) AS periodDeposited,
            (SELECT COUNT(*) FROM alli_deposits WHERE created_at >= ? AND created_at < ?) AS periodDepositCount,
            (SELECT COALESCE(SUM(net_amount),0) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent') AS withdrawn,
            (SELECT COUNT(*) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent') AS withdrawalCount,
            (SELECT COALESCE(SUM(net_amount),0) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent' AND sent_at >= ? AND sent_at < ?) AS periodWithdrawn,
            (SELECT COUNT(*) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent' AND sent_at >= ? AND sent_at < ?) AS periodWithdrawalCount,
            (SELECT COALESCE(SUM(fee),0) FROM withdrawals WHERE currency = 'ALLI' AND status = 'sent') AS withdrawalFees,
            (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE currency = 'ALLI' AND status IN ('pending_review','approved','sending')) AS pending,
            (SELECT COUNT(*) FROM withdrawals WHERE currency = 'ALLI' AND status IN ('pending_review','approved','sending')) AS pendingCount,
            (SELECT COALESCE(SUM(ABS(amount)),0) FROM alli_entries WHERE kind IN ('swap','legacy_import')) AS swapped,
            (SELECT COALESCE(SUM(alli_balance),0) FROM users) AS heldByMembers,
            (SELECT COUNT(*) FROM users WHERE alli_balance > 0) AS holders,
            (SELECT COALESCE(SUM(amount),0) FROM alli_deposits WHERE swept_at IS NULL) AS unswept,
            (SELECT COALESCE(SUM(amount),0) FROM sweeps WHERE currency = 'ALLI' AND status = 'swept') AS swept`,
    [from, toExclusive, from, toExclusive, from, toExclusive, from, toExclusive],
  );
  const out = {};
  for (const [k, v] of Object.entries(r)) out[k] = /Count$|^holders$/.test(k) ? Number(v) : dec(v);
  return out;
}

/** One member's ALLI for the back office: totals by source, and their ALLI history (newest first). */
export async function memberAlli(db, userId, limit = 100) {
  const [[t]] = await db.query(
    `SELECT (SELECT COALESCE(SUM(amount),0) FROM alli_deposits WHERE user_id = ?) AS deposited,
            (SELECT COALESCE(SUM(ABS(amount)),0) FROM alli_entries WHERE user_id = ? AND kind IN ('swap','legacy_import')) AS swapped,
            (SELECT COALESCE(SUM(net_amount),0) FROM withdrawals WHERE user_id = ? AND currency = 'ALLI' AND status = 'sent') AS withdrawn,
            (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE user_id = ? AND currency = 'ALLI' AND status IN ('pending_review','approved','sending')) AS pending,
            (SELECT COALESCE(SUM(amount),0) FROM alli_deposits WHERE user_id = ? AND swept_at IS NULL) AS unswept`,
    [userId, userId, userId, userId, userId],
  );
  const [entries] = await db.query(
    `SELECT e.id, e.kind, e.amount, e.balance_after, e.stars, e.withdrawal_id, e.created_at, d.tx_hash AS deposit_tx, w.tx_hash AS withdrawal_tx
       FROM alli_entries e LEFT JOIN alli_deposits d ON d.id = e.alli_deposit_id LEFT JOIN withdrawals w ON w.id = e.withdrawal_id
      WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ?`,
    [userId, limit],
  );
  return {
    totals: { deposited: dec(t.deposited), swapped: dec(t.swapped), withdrawn: dec(t.withdrawn), pending: dec(t.pending), unswept: dec(t.unswept) },
    entries: entries.map((e) => ({ ...e, amount: dec(e.amount), balance_after: dec(e.balance_after) })),
  };
}

/** ALLI the member holds on chain: in their own wallet (made at sign-up) and still at their deposit address. */
export async function onChainAlli(reader, { walletAddress, depositAddress }) {
  if (!reader) return { available: false, wallet: null, depositAddress: null };
  const [w, d] = await Promise.all([reader.alliBalance(walletAddress), reader.alliBalance(depositAddress)]);
  return { available: w !== null || d !== null, wallet: w === null ? null : fromUnits(w), depositAddress: d === null ? null : fromUnits(d) };
}

/**
 * Who deposited ALLI: the newest ALLI deposits with the member, the sending address, the transaction, and whether the
 * ALLI has been swept into the hot wallet yet (and by which sweep).
 */
export async function recentAlliDeposits(db, limit = 100) {
  const [rows] = await db.query(
    `SELECT d.id, d.user_id, u.email, u.username, d.from_address, d.amount, d.tx_hash, d.block_number, d.created_at, d.swept_at,
            d.sweep_id, s.sweep_tx_hash, s.status AS sweep_status
       FROM alli_deposits d JOIN users u ON u.id = d.user_id LEFT JOIN sweeps s ON s.id = d.sweep_id
      ORDER BY d.id DESC LIMIT ?`,
    [Number(limit)],
  );
  return rows.map((r) => ({ ...r, amount: dec(r.amount) }));
}

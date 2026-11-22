import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { normaliseAddress } from '../lib/wallet.js';
import { currentSettings, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { audit } from './audit.js';
import { notify } from './notify.js';

class Forbidden extends Error {
  constructor(m) { super(m); this.statusCode = 403; }
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Free tier: a member who has never bought a membership (a free month from the migration campaign does not count).
 * With `freeTierWithdrawals` off, they may withdraw only USDT they deposited themselves: their deposits, less what they
 * withdrew (a rejected or failed withdrawal comes back) and less anything they spent. Commission, staff adjustments and
 * old-account credits stay in the balance until they buy a membership. It stops accounts made only to farm free
 * credit from cashing it out. Returns null when no limit applies, else the most they may withdraw now (units).
 */
export async function freeTierWithdrawable(conn, userId, config) {
  if (config.freeTierWithdrawals !== false) return null;
  const [[bought]] = await conn.query("SELECT 1 AS yes FROM purchases WHERE user_id = ? AND kind = 'membership' LIMIT 1", [userId]);
  if (bought) return null;
  const [[own]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('deposit','withdrawal','withdrawal_reversal') OR amount < 0 THEN amount ELSE 0 END), 0) AS own
       FROM ledger_entries WHERE user_id = ?`,
    [userId],
  );
  const left = toUnits(own.own);
  return left > 0n ? left : 0n;
}

/** Amount requested by a user in the last 24 h that is still going out (or already went). */
async function last24hTotal(conn, userId) {
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM withdrawals
      WHERE user_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY
        AND status IN ('pending_review','approved','sending','sent')`,
    [userId],
  );
  return toUnits(r.total);
}

/**
 * A user asks to withdraw `amount` USDT to `toAddress`. The amount leaves their balance at once
 * (so it cannot be spent twice); `amount - fee` is what arrives on chain.
 */
export async function requestWithdrawal(ctx, { userId, toAddress, amount, idempotencyKey = null }) {
  const { db, cfg } = ctx;
  const to = normaliseAddress(toAddress);
  if (!to || to === ZERO_ADDRESS) throw new ValidationError('Enter a valid BNB Chain (BEP-20) address');
  if (to.toLowerCase() === cfg.chain.usdtAddress.toLowerCase()) {
    throw new ValidationError('That is the USDT token contract, not a wallet. Funds sent there are lost.');
  }

  let amt;
  try { amt = toUnits(amount); } catch { throw new ValidationError('Enter a valid amount'); }

  return withTx(db, async (conn) => {
    if (idempotencyKey) {
      const [[dupe]] = await conn.query(
        'SELECT * FROM withdrawals WHERE user_id = ? AND idempotency_key = ?', [userId, idempotencyKey],
      );
      if (dupe) return { ...publicView(dupe), duplicate: true };
    }

    const settings = await currentSettings(conn);
    const s = settings.config;
    if (!s.withdrawalsEnabled) throw new ValidationError('Withdrawals are paused at the moment. Please try again later.');

    const min = toUnits(s.minWithdrawal);
    const fee = toUnits(s.withdrawalFee);
    if (amt < min) throw new ValidationError(`The minimum withdrawal is ${s.minWithdrawal} USDT`);
    if (amt <= fee) throw new ValidationError(`The amount must be more than the ${s.withdrawalFee} USDT fee`);

    // Sending to one of our own deposit addresses would just be re-credited as a deposit.
    const [[own]] = await conn.query('SELECT id FROM users WHERE deposit_address = ?', [to]);
    if (own) throw new ValidationError('That is an ALLI Run deposit address. Withdraw to your own external wallet.');

    // Lock the user row so two simultaneous requests can't both pass the daily-limit check.
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
    const limit = toUnits(s.dailyWithdrawalLimit);
    if (limit > 0n && (await last24hTotal(conn, userId)) + amt > limit) {
      throw new ValidationError(`This would exceed the daily withdrawal limit of ${s.dailyWithdrawalLimit} USDT`);
    }

    const ownLeft = await freeTierWithdrawable(conn, userId, s);
    if (ownLeft !== null && amt > ownLeft) {
      throw new ValidationError(
        ownLeft > 0n
          ? `Until you buy a membership you can withdraw only USDT you deposited yourself: up to ${fromUnits(ownLeft)} USDT now. Commission and bonuses become withdrawable once you are a member.`
          : 'Until you buy a membership you can withdraw only USDT you deposited yourself. Commission and bonuses become withdrawable once you are a member.',
      );
    }

    const auto = toUnits(s.autoApproveBelow);
    const status = auto > 0n && amt <= auto ? 'approved' : 'pending_review';

    let id;
    try {
      const [res] = await conn.query(
        `INSERT INTO withdrawals (user_id, to_address, amount, fee, net_amount, status, config_version_id, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, to, fromUnits(amt), fromUnits(fee), fromUnits(amt - fee), status, settings.id, idempotencyKey],
      );
      id = Number(res.insertId);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw Object.assign(new Error('Duplicate request'), { statusCode: 409 });
      throw err;
    }
    // Throws InsufficientFunds (402) and rolls everything back if the balance is too low.
    await post(conn, { userId, amount: -amt, kind: 'withdrawal', refType: 'withdrawal', refId: id });

    const [[row]] = await conn.query('SELECT * FROM withdrawals WHERE id = ?', [id]);
    return publicView(row);
  });
}

/** Returns the money to the user's balance and closes the withdrawal. Runs inside a transaction. */
async function refund(conn, w, status, { reason = null, reviewerId = null, error = null } = {}) {
  await conn.query(
    `UPDATE withdrawals SET status = ?, reason = COALESCE(?, reason), error = COALESCE(?, error),
            reviewed_by = COALESCE(?, reviewed_by), reviewed_at = COALESCE(reviewed_at, IF(? IS NULL, NULL, UTC_TIMESTAMP()))
      WHERE id = ?`,
    [status, reason, error, reviewerId, reviewerId, w.id],
  );
  await post(conn, { userId: w.user_id, amount: toUnits(w.amount), kind: 'withdrawal_reversal', refType: 'withdrawal', refId: w.id });
}

export async function cancelWithdrawal(ctx, { userId, id }) {
  return withTx(ctx.db, async (conn) => {
    const [[w]] = await conn.query('SELECT * FROM withdrawals WHERE id = ? AND user_id = ? FOR UPDATE', [id, userId]);
    if (!w) throw Object.assign(new Error('Withdrawal not found'), { statusCode: 404 });
    if (w.status !== 'pending_review') throw new ValidationError('This withdrawal is already being processed and can no longer be cancelled');
    await refund(conn, w, 'cancelled');
    return { ok: true };
  });
}

/**
 * Admin approves one or more withdrawals.
 * Only rows still in pending_review are approved; the rest are reported back.
 */
export async function approveWithdrawals(ctx, admin, { ids, ip = null }) {
  const { db } = ctx;
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isInteger))];
  if (!list.length) throw new ValidationError('Select at least one withdrawal');
  if (list.length > 200) throw new ValidationError('Approve at most 200 at a time');

  const [res] = await db.query(
    `UPDATE withdrawals SET status = 'approved', reviewed_by = ?, reviewed_at = UTC_TIMESTAMP()
      WHERE status = 'pending_review' AND id IN (?)`,
    [admin.id, list],
  );
  await audit(db, { actorId: admin.id, ip, action: 'withdrawal.approve', details: { ids: list, approved: res.affectedRows } });
  return { approved: res.affectedRows, requested: list.length };
}

export async function rejectWithdrawal(ctx, admin, { id, reason, ip = null }) {
  const text = String(reason ?? '').trim();
  if (!text) throw new ValidationError('Give a reason. The user will see it.');
  const result = await withTx(ctx.db, async (conn) => {
    const [[w]] = await conn.query('SELECT * FROM withdrawals WHERE id = ? FOR UPDATE', [id]);
    if (!w) throw Object.assign(new Error('Withdrawal not found'), { statusCode: 404 });
    // Approved-but-not-yet-signed can still be pulled back; once signed it's on its way.
    if (!['pending_review', 'approved'].includes(w.status)) {
      throw new ValidationError(`Cannot reject a withdrawal that is ${w.status}`);
    }
    await refund(conn, w, 'rejected', { reason: text.slice(0, 500), reviewerId: admin.id });
    return w;
  });
  await audit(ctx.db, { actorId: admin.id, ip, action: 'withdrawal.reject', details: { id, reason: text } });
  await notifyUser(ctx, result.user_id, 'Your ALLI Run withdrawal was not approved',
    `Your withdrawal of ${fromUnits(toUnits(result.amount))} USDT was not approved and the amount is back in your balance.\n\nReason: ${text}`);
  return { ok: true };
}

/** Tells the member about their withdrawal: in the app, and by email (always: it is their money). */
export async function notifyUser({ db, log }, userId, subject, text) {
  try {
    await notify(db, userId, {
      kind: 'withdrawal', title: subject.replace(/^Your ALLI Run withdrawal/, 'Your withdrawal'), body: text,
      link: '/account/balance', cta: 'See your balance',
    });
  } catch (err) {
    log?.error?.({ err, userId }, 'withdrawal notice failed');
  }
}

/** What a member sees about their own withdrawal (no raw tx, no internal notes). */
export function publicView(w) {
  return {
    id: w.id,
    toAddress: w.to_address,
    amount: w.amount,
    fee: w.fee,
    netAmount: w.net_amount,
    status: w.status,
    reason: w.status === 'rejected' ? w.reason : null,
    txHash: w.tx_hash && ['sending', 'sent', 'failed'].includes(w.status) ? w.tx_hash : null,
    createdAt: w.created_at,
    sentAt: w.sent_at,
  };
}

export async function listUserWithdrawals(db, userId) {
  const [rows] = await db.query('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 50', [userId]);
  return rows.map(publicView);
}

export { refund as refundWithdrawal };

import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { normaliseAddress } from '../lib/wallet.js';
import { currentSettings, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { audit } from './audit.js';
import { notify } from './notify.js';
import { isActiveMember } from './users.js';

class Forbidden extends Error {
  constructor(m) { super(m); this.statusCode = 403; }
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Free tier: a member who has no paid membership running: one who has never bought a membership (a free month from the
 * migration campaign does not count) and one whose bought membership has run out because they did not renew it.
 * With `freeTierWithdrawals` off, they may withdraw only USDT (or ALLI) they deposited themselves: their deposits, less what they
 * withdrew (a rejected or failed withdrawal comes back) and less anything they spent. Commission, staff adjustments and
 * old-account credits stay in the balance until they buy a membership. It stops accounts made only to farm free
 * credit from cashing it out. Returns null when no limit applies, else the most they may withdraw now (units).
 */
export async function freeTierWithdrawable(conn, userId, config, currency = 'USDT') {
  if (config.freeTierWithdrawals !== false) return null;
  const [[bought]] = await conn.query("SELECT 1 AS yes FROM purchases WHERE user_id = ? AND kind = 'membership' LIMIT 1", [userId]);
  if (bought) {
    const [[u]] = await conn.query('SELECT membership_expires_at FROM users WHERE id = ?', [userId]);
    if (u && isActiveMember(u)) return null;
  }
  if (currency === 'ALLI') {
    // Only ALLI they deposited themselves, less what they withdrew (a rejected or failed withdrawal comes back) and
    // less what they transferred to another member. ALLI from stars, old-account credit or another member's transfer
    // stays in ALLI APP until they buy a membership. alli_entries keeps the amount positive; the kind gives the sign.
    const [[own]] = await conn.query(
      `SELECT COALESCE(SUM(CASE kind
                              WHEN 'withdrawal' THEN -ABS(amount)
                              WHEN 'transfer_out' THEN -ABS(amount)
                              ELSE ABS(amount)
                            END), 0) AS own
         FROM alli_entries WHERE user_id = ? AND kind IN ('deposit','withdrawal','withdrawal_reversal','transfer_out')`,
      [userId],
    );
    const left = toUnits(own.own);
    return left > 0n ? left : 0n;
  }
  const [[own]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('deposit','withdrawal','withdrawal_reversal') OR (amount < 0 AND NOT (kind = 'adjustment' AND ref_type = 'commission_correction')) THEN amount ELSE 0 END), 0) AS own
       FROM ledger_entries WHERE user_id = ?`,
    [userId],
  );
  const left = toUnits(own.own);
  return left > 0n ? left : 0n;
}

/** Amount of one currency requested by a user in the last 24 h that is still going out (or already went). */
async function last24hTotal(conn, userId, currency = 'USDT') {
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM withdrawals
      WHERE user_id = ? AND currency = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY
        AND status IN ('pending_review','approved','sending','sent')`,
    [userId, currency],
  );
  return toUnits(r.total);
}

/**
 * Moves ALLI held in ALLI APP (users.alli_balance) for a withdrawal: negative when requested, positive when it comes
 * back. One alli_entries row per change. Refuses to go below zero. The user row must already be locked.
 */
async function postAlli(conn, { userId, amount, kind, withdrawalId }) {
  const [[u]] = await conn.query('SELECT alli_balance FROM users WHERE id = ?', [userId]);
  const after = toUnits(u.alli_balance) + amount;
  if (after < 0n) throw Object.assign(new Error('Not enough ALLI in your ALLI APP balance'), { statusCode: 402 });
  await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), userId]);
  await conn.query(
    'INSERT INTO alli_entries (user_id, kind, amount, balance_after, withdrawal_id) VALUES (?, ?, ?, ?, ?)',
    [userId, kind, fromUnits(amount < 0n ? -amount : amount), fromUnits(after), withdrawalId],
  );
}

/** The withdrawal rules for one currency, from the settings. */
export function withdrawalRules(s, currency = 'USDT') {
  return currency === 'ALLI'
    ? { enabled: s.alliWithdrawalsEnabled === true, min: s.minAlliWithdrawal, fee: s.alliWithdrawalFee, dailyLimit: s.dailyAlliWithdrawalLimit, autoApproveBelow: '0', auto: s.alliAutoWithdraw === true }
    : { enabled: s.withdrawalsEnabled, min: s.minWithdrawal, fee: s.withdrawalFee, dailyLimit: s.dailyWithdrawalLimit, autoApproveBelow: s.autoApproveBelow };
}

/**
 * A user asks to withdraw `amount` of `currency` (USDT from their balance, or ALLI held in ALLI APP) to `toAddress`.
 * The amount leaves their balance at once (so it cannot be spent twice); `amount - fee` is what arrives on chain.
 * ALLI withdrawals always wait for staff review.
 */
export async function requestWithdrawal(ctx, { userId, toAddress, amount, idempotencyKey = null, currency = 'USDT' }) {
  const { db, cfg } = ctx;
  if (!['USDT', 'ALLI'].includes(currency)) throw new ValidationError('Choose USDT or ALLI');
  if (currency === 'ALLI' && !cfg.chain.alliAddress) throw new ValidationError('ALLI withdrawals are not available on this network');
  const to = normaliseAddress(toAddress);
  if (!to || to === ZERO_ADDRESS) throw new ValidationError('Enter a valid BNB Chain (BEP-20) address');
  for (const token of [cfg.chain.usdtAddress, cfg.chain.alliAddress].filter(Boolean)) {
    if (to.toLowerCase() === token.toLowerCase()) throw new ValidationError('That is a token contract, not a wallet. Funds sent there are lost.');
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
    const rules = withdrawalRules(s, currency);
    if (!rules.enabled) throw new ValidationError(`${currency} withdrawals are paused at the moment. Please try again later.`);

    const min = toUnits(rules.min);
    const fee = toUnits(rules.fee);
    if (amt < min) throw new ValidationError(`The minimum withdrawal is ${rules.min} ${currency}`);
    if (amt <= fee) throw new ValidationError(`The amount must be more than the ${rules.fee} ${currency} fee`);

    // Sending to one of our own deposit addresses would just be re-credited as a deposit.
    const [[own]] = await conn.query('SELECT id FROM users WHERE deposit_address = ?', [to]);
    if (own) throw new ValidationError('That is an ALLI APP deposit address. Withdraw to your own external wallet.');

    // Lock the user row so two simultaneous requests can't both pass the daily-limit check.
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
    const limit = toUnits(rules.dailyLimit);
    if (limit > 0n && (await last24hTotal(conn, userId, currency)) + amt > limit) {
      throw new ValidationError(`This would exceed the daily withdrawal limit of ${rules.dailyLimit} ${currency}`);
    }

    const ownLeft = await freeTierWithdrawable(conn, userId, s, currency);
    if (ownLeft !== null && currency === 'ALLI' && amt > ownLeft) {
      throw new ValidationError(
        ownLeft > 0n
          ? `Until you have an active membership you can withdraw only ALLI you deposited yourself: up to ${fromUnits(ownLeft)} ALLI now. ALLI from stars becomes withdrawable once you have an active membership.`
          : 'Until you have an active membership you can withdraw only ALLI you deposited yourself. ALLI from stars becomes withdrawable once you have an active membership.',
      );
    }
    if (ownLeft !== null && amt > ownLeft) {
      throw new ValidationError(
        ownLeft > 0n
          ? `Until you have an active membership you can withdraw only USDT you deposited yourself: up to ${fromUnits(ownLeft)} USDT now. Commission and bonuses become withdrawable once you have an active membership.`
          : 'Until you have an active membership you can withdraw only USDT you deposited yourself. Commission and bonuses become withdrawable once you have an active membership.',
      );
    }

    const auto = toUnits(rules.autoApproveBelow);
    const status = rules.auto || (auto > 0n && amt <= auto) ? 'approved' : 'pending_review';

    let id;
    try {
      const [res] = await conn.query(
        `INSERT INTO withdrawals (user_id, currency, to_address, amount, fee, net_amount, status, config_version_id, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, currency, to, fromUnits(amt), fromUnits(fee), fromUnits(amt - fee), status, settings.id, idempotencyKey],
      );
      id = Number(res.insertId);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw Object.assign(new Error('Duplicate request'), { statusCode: 409 });
      throw err;
    }
    // Throws (402) and rolls everything back if the balance is too low.
    if (currency === 'ALLI') await postAlli(conn, { userId, amount: -amt, kind: 'withdrawal', withdrawalId: id });
    else await post(conn, { userId, amount: -amt, kind: 'withdrawal', refType: 'withdrawal', refId: id });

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
  if (w.currency === 'ALLI') {
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [w.user_id]);
    await postAlli(conn, { userId: w.user_id, amount: toUnits(w.amount), kind: 'withdrawal_reversal', withdrawalId: w.id });
  } else {
    await post(conn, { userId: w.user_id, amount: toUnits(w.amount), kind: 'withdrawal_reversal', refType: 'withdrawal', refId: w.id });
  }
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
  await notifyUser(ctx, result.user_id, 'Your ALLI APP withdrawal was not approved',
    `Your withdrawal of ${fromUnits(toUnits(result.amount))} ${result.currency ?? 'USDT'} was not approved and the amount is back in your balance.\n\nReason: ${text}`);
  return { ok: true };
}

/** Tells the member about their withdrawal: in the app, and by email (always: it is their money). */
export async function notifyUser({ db, log }, userId, subject, text) {
  try {
    await notify(db, userId, {
      kind: 'withdrawal', title: subject.replace(/^Your ALLI APP withdrawal/, 'Your withdrawal'), body: text,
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
    currency: w.currency ?? 'USDT',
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

/** A member's withdrawals of one currency (USDT by default, as apps before ALLI withdrawals expect). */
export async function listUserWithdrawals(db, userId, currency = 'USDT') {
  const [rows] = await db.query('SELECT * FROM withdrawals WHERE user_id = ? AND currency = ? ORDER BY id DESC LIMIT 50', [userId, currency]);
  return rows.map(publicView);
}

export { refund as refundWithdrawal };

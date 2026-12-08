import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { freeTierWithdrawable } from './withdrawals.js';
import { notify } from './notify.js';

/**
 * Member-to-member transfers: USDT from the member's balance, or ALLI held in the app, sent to another member by
 * username or deposit address. The move is atomic and instant — no chain transaction, no fee, no staff review — so it
 * runs in one database transaction with both member rows locked, and every change leaves a history row
 * (`ledger_entries` for USDT, `alli_entries` for ALLI) next to the `transfers` row.
 *
 * The free-tier rule is the same one withdrawals use (`freeTierWithdrawable`): until a member has an active
 * membership (never bought one, or let it run out), they can transfer only the money they deposited themselves. Without it, free credit farmed on many
 * accounts could be consolidated into one paying account and withdrawn.
 */

const CURRENCIES = Object.freeze(['USDT', 'ALLI']);

/** The transfer rules for one currency, from the settings. */
export function transferRules(s, currency = 'USDT') {
  return currency === 'ALLI'
    ? { enabled: s.transfersEnabled === true, min: s.minTransferAlli, dailyLimit: s.dailyTransferAlli }
    : { enabled: s.transfersEnabled === true, min: s.minTransferUsdt, dailyLimit: s.dailyTransferUsdt };
}

/**
 * Resolve the recipient: `@username`, a bare username, or a member's deposit address. Returns `{ id, username }`.
 * Throws ValidationError for a missing, suspended or same member.
 */
async function resolveRecipient(conn, to, fromUserId) {
  const text = String(to ?? '').trim();
  if (!text) throw new ValidationError("Enter the member's username or deposit address");
  const byAddress = /^0x[0-9a-fA-F]{40}$/.test(text);
  const [rows] = byAddress
    ? await conn.query('SELECT id, username, suspended_at FROM users WHERE deposit_address = ? LIMIT 1', [text])
    : await conn.query('SELECT id, username, suspended_at FROM users WHERE username = ? LIMIT 1', [text.replace(/^@/, '')]);
  const target = rows[0];
  if (!target) {
    throw new ValidationError(byAddress ? 'No member has that deposit address' : 'No member with that username');
  }
  if (target.id === fromUserId) throw new ValidationError('You cannot transfer to yourself');
  if (target.suspended_at) throw new ValidationError('That member is suspended and cannot receive transfers');
  return target;
}

/** One transfer row as a member sees it (no internal ids of the other side beyond the public username). */
function viewOf(row, viewerId) {
  const outgoing = Number(row.from_user_id) === Number(viewerId);
  return {
    id: Number(row.id),
    currency: row.currency,
    amount: String(row.amount),
    note: row.note ?? null,
    direction: outgoing ? 'out' : 'in',
    counterpart: outgoing ? row.to_username : row.from_username,
    ...(outgoing ? { toUsername: row.to_username } : { fromUsername: row.from_username }),
    createdAt: row.created_at,
  };
}

const ROW_WITH_NAMES = `SELECT t.*, f.username AS from_username, u.username AS to_username
                          FROM transfers t
                          JOIN users f ON f.id = t.from_user_id
                          JOIN users u ON u.id = t.to_user_id`;

/** Moves ALLI held in the app between two members, writing one history row for each. Both rows must be locked. */
async function moveAlli(conn, { userId, toUserId, amount }) {
  const [[from]] = await conn.query('SELECT alli_balance FROM users WHERE id = ?', [userId]);
  const afterFrom = toUnits(from.alli_balance) - amount;
  if (afterFrom < 0n) throw Object.assign(new Error('Not enough ALLI in your ALLI balance'), { statusCode: 402 });
  const [[to]] = await conn.query('SELECT alli_balance FROM users WHERE id = ?', [toUserId]);
  const afterTo = toUnits(to.alli_balance) + amount;
  await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(afterFrom), userId]);
  await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(afterTo), toUserId]);
  // Like withdrawal rows: the amount is stored positive and the kind gives the sign.
  await conn.query(
    'INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, ?, ?, ?)',
    [userId, 'transfer_out', fromUnits(amount), fromUnits(afterFrom)],
  );
  await conn.query(
    'INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, ?, ?, ?)',
    [toUserId, 'transfer_in', fromUnits(amount), fromUnits(afterTo)],
  );
}

/**
 * Send `amount` of `currency` from one member to another. Returns the transfer as the sender sees it; a replay with
 * the same idempotency key returns the first answer with `duplicate: true` and moves no money again.
 */
export async function sendTransfer(ctx, { userId, to, currency = 'USDT', amount, note = null, idempotencyKey = null }) {
  const { db } = ctx;
  if (!CURRENCIES.includes(currency)) throw new ValidationError('Choose USDT or ALLI');
  let amt;
  try { amt = toUnits(amount); } catch { throw new ValidationError('Enter a valid amount'); }
  if (amt <= 0n) throw new ValidationError('Enter a valid amount');
  const memo = note == null ? null : String(note).trim().slice(0, 140) || null;

  return withTx(db, async (conn) => {
    if (idempotencyKey) {
      const [[dupe]] = await conn.query(`${ROW_WITH_NAMES} WHERE t.from_user_id = ? AND t.idempotency_key = ?`, [userId, idempotencyKey]);
      if (dupe) return { ...viewOf(dupe, userId), duplicate: true };
    }

    const settings = await currentSettings(conn);
    const s = settings.config;
    const rules = transferRules(s, currency);
    if (!rules.enabled) throw new ValidationError('Member transfers are paused at the moment. Please try again later.');
    const min = toUnits(rules.min);
    if (amt < min) throw new ValidationError(`The minimum transfer is ${fromUnits(min)} ${currency}`);

    const target = await resolveRecipient(conn, to, userId);

    // Lock both rows in id order: two members sending to each other at once take the same locks in the same order.
    const ids = [Number(userId), Number(target.id)].sort((a, b) => a - b);
    await conn.query('SELECT id FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE', ids);
    // Lock the money rows as well. A REPEATABLE READ transaction that updates a balance row changed after its snapshot
    // gets ER_CHECKREAD from MariaDB; a locking read first takes the latest version, and two transfers touching the
    // same balance queue here instead of failing.
    await conn.query('SELECT user_id FROM balances WHERE user_id IN (?, ?) ORDER BY user_id FOR UPDATE', ids);

    const limit = toUnits(rules.dailyLimit);
    if (limit > 0n) {
      const [[out]] = await conn.query(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM transfers
          WHERE from_user_id = ? AND currency = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY`,
        [userId, currency],
      );
      if (toUnits(out.total) + amt > limit) {
        throw new ValidationError(`This would exceed the daily transfer limit of ${rules.dailyLimit} ${currency}`);
      }
    }

    const ownLeft = await freeTierWithdrawable(conn, userId, s, currency);
    if (ownLeft !== null && amt > ownLeft) {
      const what = currency === 'ALLI' ? 'ALLI you deposited yourself' : 'USDT you deposited yourself';
      throw new ValidationError(
        ownLeft > 0n
          ? `Until you have an active membership you can transfer only ${what}: up to ${fromUnits(ownLeft)} ${currency} now.`
          : `Until you have an active membership you can transfer only ${what}.`,
      );
    }

    let id;
    try {
      const [res] = await conn.query(
        `INSERT INTO transfers (from_user_id, to_user_id, currency, amount, note, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, target.id, currency, fromUnits(amt), memo, idempotencyKey],
      );
      id = Number(res.insertId);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY' && idempotencyKey) {
        const [[dupe]] = await conn.query(`${ROW_WITH_NAMES} WHERE t.from_user_id = ? AND t.idempotency_key = ?`, [userId, idempotencyKey]);
        if (dupe) return { ...viewOf(dupe, userId), duplicate: true };
      }
      throw err;
    }

    if (currency === 'ALLI') {
      await moveAlli(conn, { userId, toUserId: target.id, amount: amt });
    } else {
      // Throws (402) and rolls the whole transfer back if the balance is too low.
      await post(conn, { userId, amount: -amt, kind: 'transfer_out', refType: 'transfer', refId: id });
      await post(conn, { userId: target.id, amount: amt, kind: 'transfer_in', refType: 'transfer', refId: id });
    }

    const amountText = fromUnits(amt);
    const senderName = `@${(await conn.query('SELECT username FROM users WHERE id = ?', [userId]))[0][0].username ?? 'a member'}`;
    await notify(conn, target.id, {
      kind: 'transfer_in',
      title: `You received ${amountText} ${currency}`,
      body: `${senderName} sent you ${amountText} ${currency} in ALLI APP.${memo ? `\n\nNote: ${memo}` : ''}\n\nIt is in your balance now.`,
      link: '/account/balance',
    });
    await notify(conn, userId, {
      kind: 'transfer_out',
      title: `You sent ${amountText} ${currency}`,
      body: `Your transfer to @${target.username ?? 'a member'} went through.${memo ? `\n\nNote: ${memo}` : ''}`,
      link: '/account/balance',
      email: false,
    });

    // The saved row, so the client gets the same shape the history returns (and the database's timestamp).
    const [[saved]] = await conn.query(`${ROW_WITH_NAMES} WHERE t.id = ?`, [id]);
    return { ...viewOf(saved, userId), toUsername: target.username, duplicate: false };
  }, { isolation: 'READ COMMITTED' });
}

/**
 * Answers whether an address is a member's deposit address. The withdraw screen asks this before it refuses the
 * address: if a member owns it, the money can go instantly as an internal transfer instead of an on-chain withdrawal.
 * Reveals only the username, which is already public through invite links — never the email.
 */
export async function lookupTransferRecipient(db, { userId, address }) {
  const text = String(address ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) throw new ValidationError('Enter a valid BNB Chain (BEP-20) address');
  const [[row]] = await db.query('SELECT id, username, suspended_at FROM users WHERE deposit_address = ? LIMIT 1', [text]);
  if (!row) return { member: false, self: false, suspended: false, username: null };
  const self = Number(row.id) === Number(userId);
  return { member: !self, self, suspended: row.suspended_at !== null, username: row.username };
}

/** A member's transfers of one currency, both directions, newest first. */
export async function listTransfers(db, userId, currency = 'USDT') {
  if (!CURRENCIES.includes(currency)) throw new ValidationError('Choose USDT or ALLI');
  const [rows] = await db.query(
    `${ROW_WITH_NAMES}
      WHERE t.currency = ? AND (t.from_user_id = ? OR t.to_user_id = ?)
      ORDER BY t.id DESC LIMIT 100`,
    [currency, userId, userId],
  );
  return rows.map((row) => viewOf(row, userId));
}

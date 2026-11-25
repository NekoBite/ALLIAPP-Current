import { toUnits, fromUnits } from '../lib/money.js';
import { currentSettings, ValidationError } from './settings.js';
import { post } from './ledger.js';
import { notify } from './notify.js';
import { freeTierWithdrawable } from './withdrawals.js';

/**
 * Transfers between members. A member who withdraws USDT, or ALLI held in ALLI Run, to ANOTHER MEMBER's deposit address does
 * not send anything on chain: the amount moves from their balance to the owner of that deposit address, inside ALLI Run, at
 * once, with no gas, no fee and no review. The tokens themselves stay where they are (in the hot wallet once swept), so
 * neither side is owed anything on chain. Off until staff turn it on (setting transfersEnabled); the minimums and the daily
 * limits are settings too. Called by requestWithdrawal when the destination is a member's deposit address.
 *
 * The same rule as a withdrawal decides how much a member may send: until they buy a membership they may send only what they
 * deposited themselves (freeTierWithdrawable). What a member receives does not count as theirs to withdraw until then.
 */

const short = (n) => Number(fromUnits(n)).toLocaleString('en-US', { maximumFractionDigits: 6 });

/** The transfer rules for one currency, from the settings. */
export function transferRules(s, currency = 'USDT') {
  return currency === 'ALLI'
    ? { min: s.minAlliTransfer, dailyLimit: s.dailyAlliTransferLimit }
    : { min: s.minTransfer, dailyLimit: s.dailyTransferLimit };
}

/** What a member has sent (as transfers) in the last 24 hours, in one currency. */
async function last24hSent(conn, userId, currency) {
  const [[r]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM transfers
      WHERE from_user_id = ? AND currency = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY`,
    [userId, currency],
  );
  return toUnits(r.total);
}

/** Moves ALLI held in ALLI Run (users.alli_balance) for a transfer. The user row must already be locked. */
async function moveAlli(conn, { userId, amount, kind, transferId }) {
  const [[u]] = await conn.query('SELECT alli_balance FROM users WHERE id = ?', [userId]);
  const after = toUnits(u.alli_balance) + amount;
  if (after < 0n) throw Object.assign(new Error('Not enough ALLI in your ALLI Run balance'), { statusCode: 402 });
  await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), userId]);
  await conn.query(
    'INSERT INTO alli_entries (user_id, kind, amount, balance_after, transfer_id) VALUES (?, ?, ?, ?, ?)',
    [userId, kind, fromUnits(amount < 0n ? -amount : amount), fromUnits(after), transferId],
  );
}

/** The answer a withdrawal request gets, in the shape of a withdrawal so the apps show it as sent. */
function view(t, member, to) {
  const amount = fromUnits(toUnits(t.amount));
  return {
    id: Number(t.id), currency: t.currency, toAddress: to, amount, fee: '0', netAmount: amount, status: 'sent',
    reason: null, txHash: null, createdAt: t.created_at, sentAt: t.created_at,
    transfer: true, recipient: member.username ?? null,
  };
}

/**
 * Sends `amt` (units) of `currency` from member `userId` to `member`, the owner of deposit address `to`.
 * Runs inside the caller's transaction: everything happens or nothing does.
 */
export async function sendToMember(conn, { userId, member, to, amt, currency, idempotencyKey = null }) {
  const settings = await currentSettings(conn);
  const s = settings.config;
  if (!s.transfersEnabled) throw new ValidationError('That is an ALLI Run deposit address. Withdraw to your own external wallet.');
  if (Number(member.id) === Number(userId)) throw new ValidationError('That is your own deposit address. Enter the address of another member, or your own external wallet to withdraw.');
  if (member.suspended_at) throw new ValidationError('That member cannot receive transfers right now.');

  if (idempotencyKey) {
    const [[dupe]] = await conn.query('SELECT * FROM transfers WHERE from_user_id = ? AND idempotency_key = ?', [userId, idempotencyKey]);
    if (dupe) return { ...view(dupe, member, to), duplicate: true };
  }

  const rules = transferRules(s, currency);
  if (amt < toUnits(rules.min)) throw new ValidationError(`The minimum transfer is ${rules.min} ${currency}`);

  // Both members are locked, lowest id first, so two transfers in opposite directions cannot deadlock. The sender's row also
  // keeps two simultaneous requests from both passing the daily-limit and balance checks.
  const [first, second] = [Number(userId), Number(member.id)].sort((a, b) => a - b);
  await conn.query('SELECT id FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE', [first, second]);

  const limit = toUnits(rules.dailyLimit);
  if (limit > 0n && (await last24hSent(conn, userId, currency)) + amt > limit) {
    throw new ValidationError(`This would exceed the daily transfer limit of ${rules.dailyLimit} ${currency}`);
  }
  const ownLeft = await freeTierWithdrawable(conn, userId, s, currency);
  if (ownLeft !== null && amt > ownLeft) {
    const what = currency === 'ALLI' ? 'ALLI you deposited yourself' : 'USDT you deposited yourself';
    throw new ValidationError(
      ownLeft > 0n
        ? `Until you buy a membership you can send only ${what}: up to ${fromUnits(ownLeft)} ${currency} now.`
        : `Until you buy a membership you can send only ${what}.`,
    );
  }

  let id;
  try {
    const [res] = await conn.query(
      'INSERT INTO transfers (from_user_id, to_user_id, currency, amount, to_address, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, member.id, currency, fromUnits(amt), to, idempotencyKey],
    );
    id = Number(res.insertId);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw Object.assign(new Error('Duplicate request'), { statusCode: 409 });
    throw err;
  }
  // Throws (402) and rolls everything back if the sender's balance is too low.
  if (currency === 'ALLI') {
    await moveAlli(conn, { userId, amount: -amt, kind: 'transfer_out', transferId: id });
    await moveAlli(conn, { userId: member.id, amount: amt, kind: 'transfer_in', transferId: id });
  } else {
    await post(conn, { userId, amount: -amt, kind: 'transfer_out', refType: 'transfer', refId: id });
    await post(conn, { userId: member.id, amount: amt, kind: 'transfer_in', refType: 'transfer', refId: id });
  }

  const [[sender]] = await conn.query('SELECT username FROM users WHERE id = ?', [userId]);
  const who = sender?.username ? `@${sender.username}` : 'A member';
  const to_ = member.username ? `@${member.username}` : 'another member';
  const link = currency === 'ALLI' ? '/wallet/alli' : '/account/balance';
  await notify(conn, member.id, {
    kind: 'deposit', title: `You received ${short(amt)} ${currency}`,
    body: `${who} sent you ${short(amt)} ${currency} inside ALLI Run. It is in your balance.`,
    link, cta: 'See your balance',
  });
  await notify(conn, userId, {
    kind: 'withdrawal', title: `You sent ${short(amt)} ${currency}`,
    body: `${short(amt)} ${currency} went to ${to_} inside ALLI Run. It arrived at once.`,
    link, email: false,
  });

  const [[t]] = await conn.query('SELECT * FROM transfers WHERE id = ?', [id]);
  return view(t, member, to);
}

/** Transfers a member sent or received, newest first, for their history. */
export async function listMemberTransfers(db, userId, limit = 50) {
  const [rows] = await db.query(
    `SELECT t.id, t.currency, t.amount, t.created_at, t.from_user_id, t.to_user_id, f.username AS from_username, r.username AS to_username
       FROM transfers t JOIN users f ON f.id = t.from_user_id JOIN users r ON r.id = t.to_user_id
      WHERE t.from_user_id = ? OR t.to_user_id = ? ORDER BY t.id DESC LIMIT ?`,
    [userId, userId, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id), currency: r.currency, amount: fromUnits(toUnits(r.amount)), createdAt: r.created_at,
    direction: Number(r.from_user_id) === Number(userId) ? 'sent' : 'received',
    counterparty: Number(r.from_user_id) === Number(userId) ? r.to_username : r.from_username,
  }));
}

/** For the back office: the latest transfers between members, and the totals. */
export async function transferOverview(db, limit = 100) {
  const [[t]] = await db.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN currency = 'USDT' THEN amount END), 0) AS usdt,
            COALESCE(SUM(CASE WHEN currency = 'ALLI' THEN amount END), 0) AS alli FROM transfers`,
  );
  const [rows] = await db.query(
    `SELECT t.id, t.currency, t.amount, t.created_at, t.to_address, f.id AS from_id, f.email AS from_email, f.username AS from_username,
            r.id AS to_id, r.email AS to_email, r.username AS to_username
       FROM transfers t JOIN users f ON f.id = t.from_user_id JOIN users r ON r.id = t.to_user_id ORDER BY t.id DESC LIMIT ?`,
    [limit],
  );
  return {
    totals: { count: Number(t.n), usdt: fromUnits(toUnits(t.usdt)), alli: fromUnits(toUnits(t.alli)) },
    rows: rows.map((r) => ({ ...r, amount: fromUnits(toUnits(r.amount)) })),
  };
}

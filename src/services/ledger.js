import { fromUnits } from '../lib/money.js';

export class InsufficientFunds extends Error {
  constructor() { super('Insufficient balance'); this.statusCode = 402; }
}

/** Credit (amount > 0) or debit (amount < 0) a balance and write the ledger row. Must run in a transaction. */
export async function post(conn, { userId, amount, kind, refType = null, refId = null }) {
  if (amount === 0n) return null;
  const amt = fromUnits(amount < 0n ? -amount : amount);
  // CAST is essential: MariaDB turns a string operand of + or - into a floating-point DOUBLE,
  // so "available - '50.01'" would leave 99.990000000000010000 instead of 99.99.
  if (amount > 0n) {
    await conn.query('UPDATE balances SET available = available + CAST(? AS DECIMAL(38,18)) WHERE user_id = ?', [amt, userId]);
  } else {
    // Conditional update: never lets a balance go negative, even under concurrent requests.
    const [res] = await conn.query(
      `UPDATE balances SET available = available - CAST(? AS DECIMAL(38,18))
        WHERE user_id = ? AND available >= CAST(? AS DECIMAL(38,18))`,
      [amt, userId, amt],
    );
    if (res.affectedRows === 0) throw new InsufficientFunds();
  }
  const [res] = await conn.query(
    'INSERT INTO ledger_entries (user_id, amount, kind, ref_type, ref_id) VALUES (?, ?, ?, ?, ?)',
    [userId, fromUnits(amount), kind, refType, refId],
  );
  return Number(res.insertId);
}

export async function balanceOf(db, userId) {
  const [rows] = await db.query('SELECT available FROM balances WHERE user_id = ?', [userId]);
  return rows[0]?.available ?? '0';
}

import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';

/**
 * Deposit sweeping into the hot wallet, which is also the gas tank (see migrations/015_sweeps.sql for the life of a
 * sweep, and 016_hot_wallet.sql for the hot wallet and the treasury). The code calls it `treasury`, its name until 016.
 *
 * `treasury` is the hot wallet's chain adapter (lib/payout.js: getNativeBalance, getNonce, signNative,
 * broadcast, getReceipt, getBlockNumber, address). `chain` is the deposit addresses' adapter (lib/sweep.js).
 * Each call does at most one thing, like the payout worker, and every transaction is saved before it is broadcast.
 */

const STATUS_KEY = 'sweep.status';
const short = (err) => String(err?.shortMessage || err?.message || err).slice(0, 900);

async function setStatus(db, status) {
  await db.query(
    'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [STATUS_KEY, JSON.stringify({ ...status, at: new Date().toISOString() })],
  );
}

export async function sweepStatus(db) {
  const [[row]] = await db.query('SELECT value FROM worker_state WHERE name = ?', [STATUS_KEY]);
  return row ? JSON.parse(row.value) : null;
}

const REQUEST_KEY = 'sweep.request';

/** Staff ask the sweeper to look now instead of waiting for its next poll. The worker (a separate process) takes it. */
export async function requestSweep(db) {
  await db.query(
    'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [REQUEST_KEY, new Date().toISOString()],
  );
}

/** For the worker: true once per request (the request is cleared as it is taken). */
export async function takeSweepRequest(db) {
  const [res] = await db.query('DELETE FROM worker_state WHERE name = ?', [REQUEST_KEY]);
  return res.affectedRows > 0;
}

/** The deposits table behind each sweepable token. */
const DEPOSITS_TABLE = { USDT: 'deposits', ALLI: 'alli_deposits' };

/**
 * What a sweep may move: the member's credited deposits not swept yet (up to `lastId`), never more than the address
 * holds. Anything the address holds beyond that was never credited (a deposit the watcher missed): it is left where it
 * is, so the deposit check (services/reconcile.js) still sees it, finds its transaction and credits it. Sweeping the
 * whole balance would carry it into the hot wallet and hide it.
 */
async function creditedUnswept(db, currency, userId, lastId = null) {
  const [[r]] = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM ${DEPOSITS_TABLE[currency]}
      WHERE user_id = ? AND swept_at IS NULL ${lastId ? 'AND id <= ?' : ''}`,
    lastId ? [userId, lastId] : [userId],
  );
  return toUnits(r.total);
}
const min = (a, b) => (a < b ? a : b);

/** What a deposit address holds of the sweep's token. */
const tokenBalance = (chain, currency, address) => (currency === 'ALLI' ? chain.getAlliBalance(address) : chain.getUsdtBalance(address));

const defaults = (opts) => ({
  confirmations: opts.confirmations ?? 3,
  minUsdt: opts.minUsdt ?? toUnits('1'),
  // ALLI is swept once a deposit address holds at least this much (SWEEP_MIN_ALLI).
  minAlli: opts.minAlli ?? toUnits('1'),
  gasBufferPercent: BigInt(opts.gasBufferPercent ?? 20),
  maxAttempts: opts.maxAttempts ?? 3,
  minTreasuryBnb: opts.minTreasuryBnb ?? toUnits('0.005'),
  // Where swept USDT goes: the hot wallet (`hotWalletAddress`; `treasuryAddress` is its name before 016).
  treasuryAddress: opts.hotWalletAddress ?? opts.treasuryAddress,
});

/** Back to ready for another try, or failed once it has been tried enough. Clears the transaction that did not work. */
async function retry(db, s, o, error) {
  const attempts = Number(s.attempts) + 1;
  const status = attempts >= o.maxAttempts ? 'failed' : 'ready';
  await db.query(
    `UPDATE sweeps SET status = ?, attempts = ?, error = ?, gas_tx_hash = NULL, gas_raw_tx = NULL, gas_nonce = NULL,
            sweep_tx_hash = NULL, sweep_raw_tx = NULL, sweep_nonce = NULL WHERE id = ?`,
    [status, attempts, String(error).slice(0, 1000), s.id],
  );
  return { action: status === 'failed' ? 'failed' : 'retry', id: s.id, error };
}

/**
 * A withdrawal being sent, or a move to the treasury, uses the hot wallet's next nonce: a gas transfer must wait for
 * it, and the other way round.
 */
export async function treasuryBusyWithWithdrawal(db) {
  const [[row]] = await db.query(
    `SELECT (SELECT id FROM withdrawals WHERE status = 'sending' LIMIT 1) AS w,
            (SELECT id FROM hot_wallet_transfers WHERE status = 'sending' LIMIT 1) AS t`,
  );
  return !!(row.w || row.t);
}

export async function treasuryBusyWithSweep(db) {
  const [[row]] = await db.query(
    `SELECT (SELECT id FROM sweeps WHERE status = 'funding' LIMIT 1) AS g,
            (SELECT id FROM hot_wallet_transfers WHERE status = 'sending' LIMIT 1) AS t`,
  );
  return !!(row.g || row.t);
}

async function advanceFunding(ctx, s, treasury, o) {
  const { db } = ctx;
  const receipt = await treasury.getReceipt(s.gas_tx_hash);
  if (receipt) {
    if (receipt.status !== 1) return retry(db, s, o, 'Gas transfer reverted on chain');
    const head = await treasury.getBlockNumber();
    if (head - receipt.blockNumber + 1 < o.confirmations) return { action: 'confirming_gas', id: s.id };
    await db.query(
      `UPDATE sweeps SET status = 'ready', gas_total = gas_total + CAST(? AS DECIMAL(38,18)), gas_raw_tx = NULL, error = NULL
        WHERE id = ? AND status = 'funding'`,
      [fromUnits(toUnits(s.gas_amount)), s.id],
    );
    return { action: 'funded', id: s.id };
  }
  // No receipt. If the treasury's mined nonce has moved past ours, another transaction took it: ours never lands.
  if ((await treasury.getNonce('latest')) > Number(s.gas_nonce)) {
    if (await treasury.getReceipt(s.gas_tx_hash)) return { action: 'recheck', id: s.id };
    return retry(db, s, o, 'Gas transfer was dropped and replaced');
  }
  try {
    await treasury.broadcast(s.gas_raw_tx);
  } catch (err) {
    await db.query('UPDATE sweeps SET error = ? WHERE id = ?', [short(err), s.id]);
    return { action: 'stuck', id: s.id, error: short(err) };
  }
  return { action: 'waiting_gas', id: s.id };
}

async function advanceSweeping(ctx, s, chain, o) {
  const { db } = ctx;
  const receipt = await chain.getReceipt(s.sweep_tx_hash);
  if (receipt) {
    if (receipt.status !== 1) return retry(db, s, o, 'Sweep reverted on chain');
    const head = await chain.getBlockNumber();
    if (head - receipt.blockNumber + 1 < o.confirmations) return { action: 'confirming', id: s.id };
    await withTx(db, async (conn) => {
      const [res] = await conn.query(
        "UPDATE sweeps SET status = 'swept', block_number = ?, swept_at = UTC_TIMESTAMP(), sweep_raw_tx = NULL, error = NULL WHERE id = ? AND status = 'sweeping'",
        [receipt.blockNumber, s.id],
      );
      if (res.affectedRows !== 1) return;
      await conn.query(
        `UPDATE ${DEPOSITS_TABLE[s.currency]} SET swept_at = UTC_TIMESTAMP(), sweep_id = ? WHERE user_id = ? AND swept_at IS NULL AND id <= ?`,
        [s.id, s.user_id, s.last_deposit_id],
      );
    });
    return { action: 'swept', id: s.id, currency: s.currency, amount: fromUnits(toUnits(s.amount)) };
  }
  if ((await chain.getNonce(s.deposit_address, 'latest')) > Number(s.sweep_nonce)) {
    if (await chain.getReceipt(s.sweep_tx_hash)) return { action: 'recheck', id: s.id };
    return retry(db, s, o, 'Sweep was dropped and replaced');
  }
  try {
    await chain.broadcast(s.sweep_raw_tx);
  } catch (err) {
    await db.query('UPDATE sweeps SET error = ? WHERE id = ?', [short(err), s.id]);
    return { action: 'stuck', id: s.id, error: short(err) };
  }
  return { action: 'waiting', id: s.id };
}

async function advanceReady(ctx, s, treasury, chain, o) {
  const { db } = ctx;
  if (Number(s.attempts) >= o.maxAttempts) {
    await db.query("UPDATE sweeps SET status = 'failed' WHERE id = ? AND status = 'ready'", [s.id]);
    return { action: 'failed', id: s.id };
  }
  const amount = min(
    await tokenBalance(chain, s.currency, s.deposit_address),
    await creditedUnswept(db, s.currency, s.user_id, s.last_deposit_id),
  );
  if (amount === 0n) {
    await db.query("UPDATE sweeps SET status = 'failed', error = ? WHERE id = ?", [`The deposit address holds no ${s.currency} now`, s.id]);
    return { action: 'failed', id: s.id, error: 'empty' };
  }
  const quote = await chain.quoteSweep({ token: s.currency, from: s.deposit_address, to: s.to_address, amount });
  const native = await chain.getNativeBalance(s.deposit_address);

  if (native >= quote.cost) {
    const nonce = await chain.getNonce(s.deposit_address, 'pending');
    const { raw, hash } = await chain.signSweep({
      token: s.currency, index: Number(s.user_id), to: s.to_address, amount, nonce, gasLimit: quote.gasLimit, gasPrice: quote.gasPrice,
    });
    const [res] = await db.query(
      `UPDATE sweeps SET status = 'sweeping', amount = ?, sweep_raw_tx = ?, sweep_tx_hash = ?, sweep_nonce = ?
        WHERE id = ? AND status = 'ready'`,
      [fromUnits(amount), raw, hash, nonce, s.id],
    );
    if (res.affectedRows !== 1) return { action: 'skipped', id: s.id };
    try {
      await chain.broadcast(raw);
    } catch (err) {
      await db.query('UPDATE sweeps SET error = ? WHERE id = ?', [short(err), s.id]);
      return { action: 'broadcast_error', id: s.id, error: short(err) };
    }
    return { action: 'sweep_broadcast', id: s.id, hash };
  }

  // The deposit address needs gas first: the hot wallet sends it what the transfer costs, plus a margin.
  if (await treasuryBusyWithWithdrawal(db)) return { action: 'waiting_treasury', id: s.id };
  const need = (quote.cost * (100n + o.gasBufferPercent)) / 100n - native;
  const treasuryBnb = await treasury.getNativeBalance();
  if (treasuryBnb < need + o.minTreasuryBnb) {
    const message = `The hot wallet needs more BNB for gas (has ${fromUnits(treasuryBnb)}, the next sweep needs ${fromUnits(need)})`;
    await setStatus(db, { message, treasuryBnb: fromUnits(treasuryBnb) });
    return { action: 'insufficient_gas', id: s.id, message };
  }
  const nonce = await treasury.getNonce('pending');
  const { raw, hash } = await treasury.signNative({ to: s.deposit_address, value: need, nonce });
  const [res] = await db.query(
    `UPDATE sweeps SET status = 'funding', gas_amount = ?, gas_raw_tx = ?, gas_tx_hash = ?, gas_nonce = ?
      WHERE id = ? AND status = 'ready'`,
    [fromUnits(need), raw, hash, nonce, s.id],
  );
  if (res.affectedRows !== 1) return { action: 'skipped', id: s.id };
  try {
    await treasury.broadcast(raw);
  } catch (err) {
    await db.query('UPDATE sweeps SET error = ? WHERE id = ?', [short(err), s.id]);
    return { action: 'broadcast_error', id: s.id, error: short(err) };
  }
  return { action: 'gas_broadcast', id: s.id, hash };
}

/**
 * Starts a sweep for the next member whose deposits are not swept yet and whose deposit address holds at least
 * `minUsdt` (USDT) or `minAlli` (ALLI). USDT first, then ALLI. A member whose last sweep of a token failed is left for
 * staff until a newer deposit of that token arrives.
 */
async function startNext(ctx, chain, o) {
  const { db } = ctx;
  const tokens = [['USDT', o.minUsdt]];
  if (typeof chain.getAlliBalance === 'function' && chain.alliAddress !== '') tokens.push(['ALLI', o.minAlli]);
  for (const [currency, minAmount] of tokens) {
    const table = DEPOSITS_TABLE[currency];
    const [candidates] = await db.query(
      `SELECT d.user_id, MAX(d.id) AS last_id, u.deposit_address
         FROM ${table} d JOIN users u ON u.id = d.user_id
        WHERE d.swept_at IS NULL AND u.deposit_address IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sweeps f WHERE f.user_id = d.user_id AND f.currency = ? AND f.status = 'failed'
                           AND f.last_deposit_id >= (SELECT MAX(d2.id) FROM ${table} d2 WHERE d2.user_id = d.user_id AND d2.swept_at IS NULL))
        GROUP BY d.user_id, u.deposit_address ORDER BY MIN(d.id) LIMIT 25`,
      [currency],
    );
    for (const c of candidates) {
      // The seed must give the address the member was shown, or the key would not be theirs.
      if (chain.addressFor(Number(c.user_id)) !== c.deposit_address) {
        await setStatus(db, { message: `The deposit seed does not match member #${c.user_id}'s deposit address. Sweeping stopped.` });
        return { action: 'seed_mismatch', userId: c.user_id };
      }
      const balance = min(
        await tokenBalance(chain, currency, c.deposit_address),
        await creditedUnswept(db, currency, c.user_id, c.last_id),
      );
      if (balance < minAmount) continue;
      const [res] = await db.query(
        `INSERT INTO sweeps (user_id, currency, deposit_address, to_address, amount, last_deposit_id) VALUES (?, ?, ?, ?, ?, ?)`,
        [c.user_id, currency, c.deposit_address, o.treasuryAddress, fromUnits(balance), c.last_id],
      );
      return { action: 'created', id: Number(res.insertId), userId: c.user_id, currency, amount: fromUnits(balance) };
    }
  }
  return { action: 'idle' };
}

/** One step of the sweeper. Call it from the payout worker when no withdrawal needs the treasury. */
export async function processNextSweep(ctx, treasury, chain, opts = {}) {
  const o = defaults(opts);
  if (!o.treasuryAddress) return { action: 'no_treasury' };
  const [[s]] = await ctx.db.query("SELECT * FROM sweeps WHERE status IN ('funding','sweeping','ready') ORDER BY id LIMIT 1");
  let r;
  if (s?.status === 'funding') r = await advanceFunding(ctx, s, treasury, o);
  else if (s?.status === 'sweeping') r = await advanceSweeping(ctx, s, chain, o);
  else if (s) r = await advanceReady(ctx, s, treasury, chain, o);
  else r = await startNext(ctx, chain, o);
  if (!['insufficient_gas', 'seed_mismatch'].includes(r.action)) {
    await setStatus(ctx.db, { message: r.action === 'idle' ? 'idle' : `${r.action}${r.id ? ` #${r.id}` : ''}` });
  }
  return r;
}

/** For the back office: totals (USDT, and ALLI apart), the latest sweeps, and the sweeper's last message. */
export async function sweepOverview(db) {
  const [[t]] = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN status = 'swept' AND currency = 'USDT' THEN amount END),0) AS swept,
            COUNT(CASE WHEN status = 'swept' AND currency = 'USDT' THEN 1 END) AS sweptCount,
            COALESCE(SUM(CASE WHEN status = 'swept' AND currency = 'ALLI' THEN amount END),0) AS alliSwept,
            COUNT(CASE WHEN status = 'swept' AND currency = 'ALLI' THEN 1 END) AS alliSweptCount,
            COALESCE(SUM(gas_total),0) AS gas,
            COALESCE(SUM(CASE WHEN currency = 'USDT' THEN gas_total END),0) AS gasUsdt,
            COALESCE(SUM(CASE WHEN currency = 'ALLI' THEN gas_total END),0) AS gasAlli,
            COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed,
            COUNT(CASE WHEN status IN ('ready','funding','sweeping') THEN 1 END) AS active FROM sweeps`,
  );
  const [rows] = await db.query(
    `SELECT s.id, s.user_id, s.currency, u.email, s.deposit_address, s.amount, s.status, s.attempts, s.gas_total, s.sweep_tx_hash,
            s.gas_tx_hash, s.error, s.created_at, s.swept_at
       FROM sweeps s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 50`,
  );
  return { totals: t, rows, status: await sweepStatus(db) };
}

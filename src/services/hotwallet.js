import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { audit } from './audit.js';
import { currentSettings, ValidationError } from './settings.js';
import { currentTreasury, assertSuperadminStepUp, notifySuperadmins } from './treasury.js';

/**
 * The hot wallet and the watch-only treasury (see migrations/016_hot_wallet.sql).
 *
 * The hot wallet's key is in .env.payout and only the treasury worker reads it. This file holds what the back office
 * asks of it (move funds to the treasury, cancel a move) and what the worker does with those requests, one at a time.
 */

const short = (err) => String(err?.shortMessage || err?.message || err).slice(0, 900);
export const TRANSFER_TOKENS = ['USDT', 'BNB', 'ALLI'];

/**
 * The hot wallet signs one transaction at a time, so two never take the same nonce: a withdrawal being sent, a gas
 * transfer to a deposit address, and a move to the treasury each wait for the others. Returns what is in flight.
 */
export async function hotWalletInFlight(db) {
  const [[r]] = await db.query(
    `SELECT (SELECT id FROM withdrawals WHERE status = 'sending' LIMIT 1) AS withdrawal,
            (SELECT id FROM sweeps WHERE status = 'funding' LIMIT 1) AS gas,
            (SELECT id FROM hot_wallet_transfers WHERE status = 'sending' LIMIT 1) AS transfer`,
  );
  return { withdrawal: r.withdrawal ?? null, gas: r.gas ?? null, transfer: r.transfer ?? null };
}

// ---------------------------------------------------------------- the back office

/**
 * A superadmin asks the worker to move `amount` of `token` from the hot wallet to the treasury. The destination is
 * always the current treasury: it cannot be typed in, so a stolen admin session cannot send funds anywhere else.
 */
export async function requestTransfer(ctx, admin, { token, amount, ip = null }) {
  assertSuperadminStepUp(ctx.cfg, admin, 'move funds from the hot wallet');
  const t = String(token ?? '').toUpperCase();
  if (!TRANSFER_TOKENS.includes(t)) throw new ValidationError('Choose USDT, BNB or ALLI');
  if (t === 'ALLI' && !ctx.cfg.chain.alliAddress) throw new ValidationError('No ALLI contract is set on this network');
  let value;
  try { value = toUnits(amount); } catch { throw new ValidationError('The amount must be a number'); }
  if (value <= 0n) throw new ValidationError('The amount must be more than 0');
  const treasury = await currentTreasury(ctx.db);
  if (!treasury) throw new ValidationError('Set the treasury address first');

  const row = await withTx(ctx.db, async (conn) => {
    const [[open]] = await conn.query("SELECT COUNT(*) AS n FROM hot_wallet_transfers WHERE status IN ('approved','sending') FOR UPDATE");
    if (Number(open.n) >= 5) throw new ValidationError('Five moves are already waiting. Let them finish first.');
    const [res] = await conn.query(
      'INSERT INTO hot_wallet_transfers (token, amount, to_address, requested_by) VALUES (?, ?, ?, ?)',
      [t, fromUnits(value), treasury.address, admin.id],
    );
    await audit(conn, { actorId: admin.id, ip, action: 'hotwallet.transfer_requested', details: { id: res.insertId, token: t, amount: fromUnits(value), to: treasury.address } });
    const [[r]] = await conn.query('SELECT * FROM hot_wallet_transfers WHERE id = ?', [res.insertId]);
    return r;
  });
  await notifySuperadmins(ctx, {
    subject: `ALLI Run: ${fromUnits(value)} ${t} moving to the treasury`,
    text: [`${admin.email} asked the hot wallet to send ${fromUnits(value)} ${t} to the treasury:`, treasury.address, '',
      'If you did not expect this, sign in to the back office and cancel it now (System Wallet & Gas).'].join('\n'),
  });
  return row;
}

/** Only while it is still waiting: once signed, it is on its way. */
export async function cancelTransfer(ctx, admin, id, ip = null) {
  if (admin.role !== 'superadmin') throw Object.assign(new Error('Only a superadmin can cancel a move'), { statusCode: 403 });
  const [res] = await ctx.db.query(
    "UPDATE hot_wallet_transfers SET status = 'cancelled' WHERE id = ? AND status = 'approved'",
    [Number(id)],
  );
  if (res.affectedRows === 0) throw new ValidationError('That move is already being sent, or is finished');
  await audit(ctx.db, { actorId: admin.id, ip, action: 'hotwallet.transfer_cancelled', details: { id: Number(id) } });
}

export async function listTransfers(db, limit = 30) {
  const [rows] = await db.query(
    `SELECT t.id, t.token, t.amount, t.to_address, t.status, t.tx_hash, t.error, t.created_at, t.sent_at, u.email AS requested_by
       FROM hot_wallet_transfers t LEFT JOIN users u ON u.id = t.requested_by ORDER BY t.id DESC LIMIT ?`,
    [limit],
  );
  return rows;
}

// ---------------------------------------------------------------- the worker

/**
 * One step of moving funds to the treasury, like a withdrawal: an in-flight transfer is checked or re-broadcast as is;
 * otherwise the oldest waiting one is checked, signed, saved, then broadcast.
 * `hot` is the hot wallet's adapter (lib/payout.js). Returns a short description of what happened.
 */
export async function processNextTransfer(ctx, hot, opts = {}) {
  const { db } = ctx;
  const confirmations = opts.confirmations ?? 3;
  const minNative = opts.minNative ?? toUnits('0.005');

  const [[inflight]] = await db.query("SELECT * FROM hot_wallet_transfers WHERE status = 'sending' ORDER BY id LIMIT 1");
  if (inflight) {
    const receipt = await hot.getReceipt(inflight.tx_hash);
    if (receipt) {
      if (receipt.status !== 1) {
        await db.query("UPDATE hot_wallet_transfers SET status = 'failed', error = 'Reverted on chain', raw_tx = NULL WHERE id = ?", [inflight.id]);
        return { action: 'failed', id: inflight.id };
      }
      const head = await hot.getBlockNumber();
      if (head - receipt.blockNumber + 1 < confirmations) return { action: 'confirming', id: inflight.id };
      await db.query(
        "UPDATE hot_wallet_transfers SET status = 'sent', block_number = ?, sent_at = UTC_TIMESTAMP(), raw_tx = NULL, error = NULL WHERE id = ? AND status = 'sending'",
        [receipt.blockNumber, inflight.id],
      );
      return { action: 'sent', id: inflight.id };
    }
    if ((await hot.getNonce('latest')) > Number(inflight.tx_nonce)) {
      if (await hot.getReceipt(inflight.tx_hash)) return { action: 'recheck', id: inflight.id };
      await db.query("UPDATE hot_wallet_transfers SET status = 'failed', error = 'Dropped and replaced', raw_tx = NULL WHERE id = ?", [inflight.id]);
      return { action: 'dropped', id: inflight.id };
    }
    try {
      await hot.broadcast(inflight.raw_tx);
    } catch (err) {
      await db.query('UPDATE hot_wallet_transfers SET error = ? WHERE id = ?', [short(err), inflight.id]);
      return { action: 'stuck', id: inflight.id, error: short(err) };
    }
    return { action: 'waiting', id: inflight.id };
  }

  const [[next]] = await db.query("SELECT * FROM hot_wallet_transfers WHERE status = 'approved' ORDER BY id LIMIT 1");
  if (!next) return { action: 'idle' };
  const busy = await hotWalletInFlight(db);
  if (busy.withdrawal || busy.gas) return { action: 'waiting_hot_wallet', id: next.id };

  const fail = async (error) => {
    await db.query("UPDATE hot_wallet_transfers SET status = 'failed', error = ? WHERE id = ? AND status = 'approved'", [error, next.id]);
    return { action: 'failed', id: next.id, error };
  };
  // The treasury may have changed since the move was asked for: never send to an address that is no longer it.
  const treasury = await currentTreasury(db);
  if (!treasury || treasury.address.toLowerCase() !== next.to_address.toLowerCase()) {
    return fail('The treasury address changed after this was requested. Ask again.');
  }

  const amount = toUnits(next.amount);
  const [native, usdt, alli] = await Promise.all([hot.getNativeBalance(), hot.getUsdtBalance(), hot.getAlliBalance()]);
  if (next.token === 'BNB') {
    if (native - amount < minNative) return fail(`The hot wallet must keep ${fromUnits(minNative)} BNB for gas (it has ${fromUnits(native)})`);
  } else {
    if (native < minNative) return fail(`The hot wallet needs BNB for gas (has ${fromUnits(native)})`);
    if (next.token === 'USDT') {
      if (usdt < amount) return fail(`The hot wallet has ${fromUnits(usdt)} USDT`);
      // Approved withdrawals are paid from the hot wallet: never move away what they need.
      const [[q]] = await db.query("SELECT COALESCE(SUM(net_amount),0) AS total FROM withdrawals WHERE currency = 'USDT' AND status IN ('approved','sending')");
      const owed = toUnits(q.total);
      if (usdt - amount < owed) return fail(`That would leave less than the ${fromUnits(owed)} USDT that approved withdrawals need`);
    }
    if (next.token === 'ALLI') {
      if (!hot.alliAddress || alli === null) return fail('No ALLI contract is set on this network');
      if (alli < amount) return fail(`The hot wallet has ${fromUnits(alli)} ALLI`);
      // Approved ALLI withdrawals are paid from the hot wallet too.
      const [[q]] = await db.query("SELECT COALESCE(SUM(net_amount),0) AS total FROM withdrawals WHERE currency = 'ALLI' AND status IN ('approved','sending')");
      const owed = toUnits(q.total);
      if (alli - amount < owed) return fail(`That would leave less than the ${fromUnits(owed)} ALLI that approved withdrawals need`);
    }
  }

  const nonce = await hot.getNonce('pending');
  const { raw, hash } = next.token === 'BNB'
    ? await hot.signNative({ to: next.to_address, value: amount, nonce })
    : await hot.signTransfer({ to: next.to_address, amount, nonce, token: next.token === 'ALLI' ? hot.alliAddress : hot.usdtAddress });
  const [res] = await db.query(
    "UPDATE hot_wallet_transfers SET status = 'sending', raw_tx = ?, tx_hash = ?, tx_nonce = ? WHERE id = ? AND status = 'approved'",
    [raw, hash, nonce, next.id],
  );
  if (res.affectedRows !== 1) return { action: 'skipped', id: next.id };
  try {
    await hot.broadcast(raw);
  } catch (err) {
    await db.query('UPDATE hot_wallet_transfers SET error = ? WHERE id = ?', [short(err), next.id]);
    return { action: 'broadcast_error', id: next.id, error: short(err) };
  }
  return { action: 'broadcast', id: next.id, hash };
}

/**
 * The worker's look at both wallets, for the back office: balances of the hot wallet and of the treasury (watch-only,
 * read from the chain). When the hot wallet's BNB falls below the alert threshold, superadmins are emailed once; the
 * alert re-arms when it is topped up.
 */
export async function recordWallets(ctx, hot) {
  const { db } = ctx;
  const treasury = await currentTreasury(db);
  const fmt = (b) => ({ bnb: fromUnits(b.bnb), usdt: fromUnits(b.usdt), alli: b.alli === null ? null : fromUnits(b.alli) });
  const hotBal = await hot.balancesOf(hot.address);
  const treasuryBal = treasury ? await hot.balancesOf(treasury.address) : null;
  const { config } = await currentSettings(db);
  const threshold = toUnits(config.hotWalletAlertBnb ?? '0');
  const low = threshold > 0n && hotBal.bnb < threshold;

  const prev = await walletsStatus(db);
  const alerted = low ? (prev?.alerted || false) : false;
  const value = {
    hot: { address: hot.address, ...fmt(hotBal) },
    treasury: treasury ? { address: treasury.address, ...fmt(treasuryBal) } : null,
    lowBnb: low, alerted: low ? true : false, at: new Date().toISOString(),
  };
  await db.query(
    "INSERT INTO worker_state (name, value) VALUES ('wallets', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    [JSON.stringify(value)],
  );
  if (low && !alerted) {
    await notifySuperadmins(ctx, {
      subject: 'ALLI Run: the hot wallet is low on BNB',
      text: [`The hot wallet ${hot.address} has ${fromUnits(hotBal.bnb)} BNB, below the alert threshold of ${fromUnits(threshold)} BNB.`, '',
        'Withdrawals and deposit sweeps stop when it runs out of gas. Send it BNB from the treasury.'].join('\n'),
    });
  }
  return value;
}

export async function walletsStatus(db) {
  const [[row]] = await db.query("SELECT value FROM worker_state WHERE name = 'wallets'");
  return row ? JSON.parse(row.value) : null;
}

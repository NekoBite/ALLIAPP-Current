import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { refundWithdrawal, notifyUser } from './withdrawals.js';
import { treasuryBusyWithSweep } from './sweeps.js';

const STATUS_KEY = 'payout.status';

async function setStatus(db, status) {
  await db.query(
    'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [STATUS_KEY, JSON.stringify({ ...status, at: new Date().toISOString() })],
  );
}

export async function payoutStatus(db) {
  const [[row]] = await db.query('SELECT value, updated_at FROM worker_state WHERE name = ?', [STATUS_KEY]);
  return row ? JSON.parse(row.value) : null;
}

const short = (err) => String(err?.shortMessage || err?.message || err).slice(0, 900);

/**
 * One step of the payout worker. Handles at most one withdrawal per call, in this order:
 *  1. a withdrawal already 'sending': check its receipt, re-broadcast the SAME signed tx, or close it;
 *  2. otherwise the oldest 'approved' one: check funds, sign, save, then broadcast.
 *
 * `payout` is the chain adapter (see lib/payout.js). Returns a short description of what happened.
 */
export async function processNextPayout(ctx, payout, opts = {}) {
  const { db } = ctx;
  const confirmations = opts.confirmations ?? 3;
  const minNative = opts.minNative ?? toUnits('0.005');

  // ---- 1. In-flight transaction ----
  const [[inflight]] = await db.query("SELECT * FROM withdrawals WHERE status = 'sending' ORDER BY id LIMIT 1");
  if (inflight) {
    const receipt = await payout.getReceipt(inflight.tx_hash);
    if (receipt) {
      if (receipt.status === 1) {
        const head = await payout.getBlockNumber();
        if (head - receipt.blockNumber + 1 < confirmations) return { action: 'confirming', id: inflight.id };
        await db.query(
          "UPDATE withdrawals SET status = 'sent', block_number = ?, sent_at = UTC_TIMESTAMP(), error = NULL WHERE id = ? AND status = 'sending'",
          [receipt.blockNumber, inflight.id],
        );
        await notifyUser(ctx, inflight.user_id, 'Your ALLI Run withdrawal was sent',
          `${fromUnits(toUnits(inflight.net_amount))} ${inflight.currency ?? 'USDT'} was sent to ${inflight.to_address}.\n\nTransaction: ${ctx.cfg?.chain?.explorerUrl ?? 'https://bscscan.com'}/tx/${inflight.tx_hash}`);
        return { action: 'sent', id: inflight.id };
      }
      // Reverted: no USDT moved, so the user gets the full amount back.
      await withTx(db, (conn) => refundWithdrawal(conn, inflight, 'failed', { error: 'Transaction reverted on chain' }));
      await notifyUser(ctx, inflight.user_id, 'Your ALLI Run withdrawal failed',
        `Your withdrawal of ${fromUnits(toUnits(inflight.amount))} ${inflight.currency ?? 'USDT'} could not be completed. The full amount is back in your balance.`);
      return { action: 'failed', id: inflight.id };
    }

    // No receipt. If the wallet's confirmed nonce has moved past ours, a different transaction took
    // that nonce and ours can never be mined, so it's safe to refund.
    const minedNonce = await payout.getNonce('latest');
    if (minedNonce > Number(inflight.tx_nonce)) {
      // Our own tx may have been mined between the two calls above: look again before refunding,
      // otherwise the user would be paid on chain AND refunded.
      if (await payout.getReceipt(inflight.tx_hash)) return { action: 'recheck', id: inflight.id };
      await withTx(db, (conn) => refundWithdrawal(conn, inflight, 'failed', { error: 'Transaction was dropped and replaced' }));
      return { action: 'dropped', id: inflight.id };
    }

    // Still pending or never reached the network: broadcast the exact same signed transaction again.
    try {
      await payout.broadcast(inflight.raw_tx);
    } catch (err) {
      await db.query('UPDATE withdrawals SET error = ? WHERE id = ?', [short(err), inflight.id]);
      await setStatus(db, { message: `Withdrawal #${inflight.id} is stuck: ${short(err)}` });
      return { action: 'stuck', id: inflight.id, error: short(err) };
    }
    return { action: 'waiting', id: inflight.id };
  }

  // ---- 2. Next approved withdrawal ----
  const [[next]] = await db.query("SELECT * FROM withdrawals WHERE status = 'approved' ORDER BY id LIMIT 1");
  const [usdt, native] = await Promise.all([payout.getUsdtBalance(), payout.getNativeBalance()]);
  if (!next) {
    await setStatus(db, { address: payout.address, usdt: fromUnits(usdt), bnb: fromUnits(native), message: 'idle' });
    return { action: 'idle' };
  }

  // The hot wallet pays withdrawals, sends gas to deposit addresses being swept, and moves funds to the treasury. A gas
  // transfer or a move in flight holds its next nonce: wait for it, so two never sign with the same one.
  if (await treasuryBusyWithSweep(db)) return { action: 'waiting_sweep', id: next.id };

  const net = toUnits(next.net_amount);
  // An ALLI withdrawal is paid in the ALLI token from the same hot wallet.
  const isAlli = next.currency === 'ALLI';
  if (isAlli && !payout.alliAddress) {
    const message = `Withdrawal #${next.id} is in ALLI, but no ALLI contract is set on this network`;
    await setStatus(db, { address: payout.address, usdt: fromUnits(usdt), bnb: fromUnits(native), message });
    return { action: 'insufficient', id: next.id, message };
  }
  const held = isAlli ? ((await payout.getAlliBalance()) ?? 0n) : usdt;
  if (held < net || native < minNative) {
    const message = held < net
      ? `The hot wallet needs more ${next.currency ?? 'USDT'} (has ${fromUnits(held)}, next withdrawal needs ${fromUnits(net)})`
      : `The hot wallet needs more BNB for gas (has ${fromUnits(native)})`;
    await setStatus(db, { address: payout.address, usdt: fromUnits(usdt), bnb: fromUnits(native), message });
    return { action: 'insufficient', id: next.id, message };
  }

  const nonce = await payout.getNonce('pending');
  const { raw, hash } = await payout.signTransfer({ to: next.to_address, amount: net, nonce, ...(isAlli ? { token: payout.alliAddress } : {}) });

  // Save the signed tx BEFORE broadcasting. If an admin rejected it in the meantime, nothing is sent.
  const [res] = await db.query(
    `UPDATE withdrawals SET status = 'sending', raw_tx = ?, tx_hash = ?, tx_nonce = ?, broadcast_at = UTC_TIMESTAMP()
      WHERE id = ? AND status = 'approved'`,
    [raw, hash, nonce, next.id],
  );
  if (res.affectedRows !== 1) return { action: 'skipped', id: next.id };

  try {
    await payout.broadcast(raw);
  } catch (err) {
    // Left in 'sending': the next step re-broadcasts the same transaction or closes it safely.
    await db.query('UPDATE withdrawals SET error = ? WHERE id = ?', [short(err), next.id]);
    return { action: 'broadcast_error', id: next.id, error: short(err) };
  }
  await setStatus(db, { address: payout.address, usdt: fromUnits(isAlli ? usdt : usdt - net), bnb: fromUnits(native), message: `sending #${next.id}` });
  return { action: 'broadcast', id: next.id, hash };
}

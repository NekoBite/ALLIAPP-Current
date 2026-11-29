import { Interface, zeroPadValue, getAddress } from 'ethers';
import { toUnits, fromUnits } from '../lib/money.js';
import { TRANSFER_TOPIC, creditDeposit, creditAlliDeposit, isRangeLimitError } from './deposits.js';

/**
 * The deposit check: a second line behind the deposit watcher, run by the watcher every few minutes
 * (RECONCILE_POLL_MS) and on demand (`npm run reconcile-deposits`).
 *
 * The watcher only looks at blocks newer than the last one it scanned, so a deposit it skipped stays skipped: for example
 * ALLI sent while an older watcher that only looked for USDT was still running, or blocks lost to an RPC outage. This
 * check does not depend on blocks at all. For every member's deposit address it compares what the chain holds of each
 * token with what was credited and not swept yet. Where the chain holds more, it reads that one address's Transfer
 * history (from the member's sign-up) and credits what is missing, through the same idempotent path as the watcher:
 * one credit per transaction and log, so nothing is ever credited twice. What still does not add up after that is
 * reported (the back office warning, and one email to superadmins).
 *
 * The sweeper only ever moves credited deposits (services/sweeps.js), so a missed deposit stays at its address until
 * this check finds it, instead of being swept into the hot wallet unseen.
 */

const STATE = 'deposits.reconcile';
// Multicall3: the same address on BNB Chain mainnet and testnet (and most EVM chains). Reads hundreds of balances in
// one call; without it (a local test chain), balances are read one by one.
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)']);
const MC = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);
const BATCH = 300;
const HOUR = 3600_000;

async function balanceOne(provider, token, address) {
  const out = await provider.call({ to: token, data: ERC20.encodeFunctionData('balanceOf', [address]) });
  return ERC20.decodeFunctionResult('balanceOf', out)[0];
}

/** Map of address → token balance (bigint) for every address; an address that could not be read is left out. */
export async function tokenBalances(provider, token, addresses, { multicall = MULTICALL3 } = {}) {
  const out = new Map();
  const oneByOne = async (list) => {
    for (const a of list) {
      try { out.set(a, await balanceOne(provider, token, a)); } catch { /* left out: not compared this time */ }
    }
  };
  for (let i = 0; i < addresses.length; i += BATCH) {
    const batch = addresses.slice(i, i + BATCH);
    let results = null;
    if (multicall) {
      try {
        const calls = batch.map((a) => ({ target: token, allowFailure: true, callData: ERC20.encodeFunctionData('balanceOf', [a]) }));
        const raw = await provider.call({ to: multicall, data: MC.encodeFunctionData('aggregate3', [calls]) });
        results = MC.decodeFunctionResult('aggregate3', raw)[0];
      } catch { results = null; }
    }
    if (!results) { await oneByOne(batch); continue; }
    const retry = [];
    results.forEach((r, j) => {
      if (r.success && r.returnData && r.returnData !== '0x') out.set(batch[j], ERC20.decodeFunctionResult('balanceOf', r.returnData)[0]);
      else retry.push(batch[j]);
    });
    await oneByOne(retry);
  }
  return out;
}

/** The first block at or after `ms` (a time), by binary search; cached per hour in `memory`. */
export async function blockAtTime(provider, ms, memory = {}) {
  memory.blockAt ??= new Map();
  const key = Math.floor(ms / HOUR);
  if (memory.blockAt.has(key)) return memory.blockAt.get(key);
  const t = Math.floor((key * HOUR) / 1000);
  let lo = 0;
  let hi = await provider.getBlockNumber();
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const b = await provider.getBlock(mid);
    if (Number(b.timestamp) < t) lo = mid + 1;
    else hi = mid;
  }
  memory.blockAt.set(key, lo);
  return lo;
}

/**
 * Transfer logs of `token` into `address` in blocks `from`..`to`, in ranges the RPC accepts. With `confirm`, each one is
 * credited (once ever); returns [{ txHash, logIndex, blockNumber, from, amount, credited, alreadyCredited }].
 */
async function scanAddress({ db, provider, chain, currency, token, address, userId, from, to, confirm, log }) {
  const found = [];
  let chunk = Math.max(1, chain.blockChunk || 1000);
  let start = from;
  const table = currency === 'USDT' ? 'deposits' : 'alli_deposits';
  const credit = currency === 'USDT' ? creditDeposit : creditAlliDeposit;
  while (start <= to) {
    const end = Math.min(start + chunk - 1, to);
    let logs;
    try {
      logs = await provider.getLogs({ address: token, fromBlock: start, toBlock: end, topics: [TRANSFER_TOPIC, null, zeroPadValue(address, 32)] });
    } catch (err) {
      if (!isRangeLimitError(err) || chunk <= 1) throw err;
      chunk = Math.max(1, Math.floor(chunk / 2));
      continue;
    }
    for (const lg of logs) {
      const logIndex = lg.index ?? lg.logIndex;
      const amount = BigInt(lg.data);
      const [[had]] = await db.query(`SELECT id FROM ${table} WHERE tx_hash = ? AND log_index = ?`, [lg.transactionHash.toLowerCase(), logIndex]);
      const row = {
        txHash: lg.transactionHash, logIndex, blockNumber: lg.blockNumber, from: getAddress(`0x${lg.topics[1].slice(-40)}`),
        amount: fromUnits(amount), alreadyCredited: !!had, credited: false,
      };
      if (confirm && !had) {
        row.credited = await credit(db, { userId, txHash: lg.transactionHash, logIndex, blockNumber: lg.blockNumber, from: row.from, amount });
        if (row.credited) log?.info?.({ userId, tx: lg.transactionHash, amount: row.amount, token: currency }, 'deposit credited (deposit check)');
      }
      found.push(row);
    }
    start = end + 1;
  }
  return found;
}

async function creditedByUser(db, table) {
  const [rows] = await db.query(`SELECT user_id, COALESCE(SUM(amount), 0) AS total FROM ${table} WHERE swept_at IS NULL GROUP BY user_id`);
  return new Map(rows.map((r) => [Number(r.user_id), toUnits(r.total)]));
}

/**
 * One deposit check over every member's deposit address. `confirm` false only reports (nothing is credited, nothing is
 * saved). `memory` is kept by the caller between runs (blocks already read per address, alerts already sent).
 * `alert(newItems)` is called with discrepancies not reported before. `minUsdt` / `minAlli` ignore dust.
 * Returns { checked, tokens, credited: [...], unexplained: [...], at }.
 */
export async function reconcileDeposits({
  db, provider, chain, log = console, memory = {}, confirm = true, alert = null,
  minUsdt = toUnits(process.env.RECONCILE_MIN_USDT || '0.01'), minAlli = toUnits(process.env.RECONCILE_MIN_ALLI || '1'),
  now = Date.now(),
}) {
  memory.scanned ??= new Map();
  memory.alerted ??= new Set();
  const head = await provider.getBlockNumber();
  const safeHead = head - chain.confirmations;
  const [users] = await db.query(
    'SELECT id, email, username, deposit_address, created_at FROM users WHERE deposit_address IS NOT NULL ORDER BY id',
  );
  const tokens = [['USDT', chain.usdtAddress, 'deposits', minUsdt]];
  if (chain.alliAddress) tokens.push(['ALLI', chain.alliAddress, 'alli_deposits', minAlli]);

  const credited = [];
  const unexplained = [];
  for (const [currency, token, table, minDiff] of tokens) {
    const balances = await tokenBalances(provider, token, users.map((u) => u.deposit_address), { multicall: chain.multicall ?? MULTICALL3 });
    let book = await creditedByUser(db, table);
    for (const u of users) {
      const onChain = balances.get(u.deposit_address);
      if (onChain === undefined || onChain - (book.get(Number(u.id)) ?? 0n) < minDiff) continue;
      // More on the chain than credited: read this address's history and credit what is missing.
      const key = `${u.id}:${currency}`;
      const signupBlock = await blockAtTime(provider, new Date(u.created_at).getTime() - HOUR, memory);
      const from = memory.scanned.get(key) ?? Math.max(chain.startBlock || 0, signupBlock);
      const found = from <= safeHead
        ? await scanAddress({ db, provider, chain, currency, token, address: u.deposit_address, userId: Number(u.id), from, to: safeHead, confirm, log })
        : [];
      if (confirm) memory.scanned.set(key, safeHead + 1);
      for (const f of found.filter((x) => x.credited || (!confirm && !x.alreadyCredited))) {
        credited.push({ userId: Number(u.id), email: u.email, username: u.username, token: currency, ...f });
      }
      book = await creditedByUser(db, table);
      const pending = confirm ? 0n : found.filter((x) => !x.alreadyCredited).reduce((a, x) => a + toUnits(x.amount), 0n);
      const diff = onChain - (book.get(Number(u.id)) ?? 0n) - pending;
      if (diff >= minDiff) {
        unexplained.push({
          userId: Number(u.id), email: u.email, username: u.username, address: u.deposit_address, token: currency,
          onChain: fromUnits(onChain), credited: fromUnits(book.get(Number(u.id)) ?? 0n), difference: fromUnits(diff),
        });
      }
    }
  }

  const at = new Date(now).toISOString();
  if (confirm) {
    const fresh = unexplained.filter((x) => !memory.alerted.has(`${x.userId}:${x.token}:${x.onChain}`));
    if (fresh.length && alert) {
      try {
        await alert(fresh);
        for (const x of fresh) memory.alerted.add(`${x.userId}:${x.token}:${x.onChain}`);
      } catch (err) {
        log?.error?.({ err: err.message }, 'deposit check: the alert email failed');
      }
    }
    await db.query(
      'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
      [STATE, JSON.stringify({ at, checked: users.length, tokens: tokens.map((t) => t[0]), credited: credited.slice(0, 50), unexplained: unexplained.slice(0, 50) })],
    );
  }
  return { at, checked: users.length, tokens: tokens.map((t) => t[0]), credited, unexplained };
}

/** The last deposit check, for the back office; null before the first one. */
export async function reconcileStatus(db) {
  const [[row]] = await db.query('SELECT value FROM worker_state WHERE name = ?', [STATE]);
  return row ? JSON.parse(row.value) : null;
}

/** The email superadmins get, once per address and amount, for a deposit address the check could not explain. */
export function unexplainedEmail(items) {
  const lines = items.map((x) => `- ${x.username ? `@${x.username}` : x.email} (${x.address}): ${x.onChain} ${x.token} on chain, ${x.credited} credited, ${x.difference} ${x.token} not explained`);
  return {
    subject: `ALLI APP: ${items.length} deposit address${items.length === 1 ? ' holds' : 'es hold'} more than was credited`,
    text: [
      'The deposit check found tokens at members\' deposit addresses that no transfer it could read explains, so they were not credited:',
      '', ...lines, '',
      'They are not swept, so nothing is lost. Look up the transfer on BscScan (the address above); if it is a deposit, credit it with Dashboard → Credit a missed deposit (or npm run credit-deposit). The back office keeps showing this until it adds up.',
    ].join('\n'),
  };
}

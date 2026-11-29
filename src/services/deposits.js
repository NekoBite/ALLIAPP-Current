import { id as keccakId, zeroPadValue, getAddress } from 'ethers';
import { withTx } from '../db.js';
import { fromUnits, toUnits } from '../lib/money.js';
import { post } from './ledger.js';
import { notify } from './notify.js';
import { audit } from './audit.js';

export const TRANSFER_TOPIC = keccakId('Transfer(address,address,uint256)');
const CURSOR = 'deposits.last_block';
const STATUS = 'deposits.status';
// RPC providers cap OR-lists in topic filters; stay well under common limits.
const ADDRESS_BATCH = 200;

const topicToAddress = (t) => getAddress(`0x${t.slice(-40)}`);

/**
 * True when an RPC provider refused eth_getLogs because the block range (or the result) was too big: providers cap it
 * differently (NodeReal, Ankr, publicnode, 1rpc…), and the messages vary ("limit exceeded" -32005, "block range is too
 * wide", "query returned more than 10000 results", …).
 */
export function isRangeLimitError(err) {
  const codes = [err?.code, err?.error?.code, err?.info?.error?.code];
  if (codes.includes(-32005)) return true;
  const text = [err?.message, err?.shortMessage, err?.error?.message, err?.info?.error?.message].filter(Boolean).join(' ');
  return /limit exceeded|block range|range (is )?too|too (large|wide|many)|exceed|more than \d+ results|limited to (a )?\d+/i.test(text);
}

/**
 * The widest range the current provider accepted after refusing a wider one; kept for the life of the process, so a
 * provider with a small cap is not asked for too much on every poll.
 */
let acceptedChunk = Infinity;
export function resetDepositChunk() {
  acceptedChunk = Infinity;
}

/** The error for a provider that refuses eth_getLogs even for one block: no range is small enough. */
function refusesLogs(cause, block) {
  const why = cause?.error?.message || cause?.info?.error?.message || cause?.shortMessage || cause?.message || 'refused';
  return Object.assign(
    new Error(
      `The BSC RPC refuses eth_getLogs even for one block (block ${block}: "${why}"). It does not allow eth_getLogs, or ` +
        'its plan limit is used up. No deposit can be seen until BSC_RPC_URL points to a provider that allows eth_getLogs ' +
        '(for example NodeReal, QuickNode, Alchemy, or Ankr with an API key); then restart allirun-deposits.',
    ),
    { code: 'RPC_REFUSES_GETLOGS', cause },
  );
}

/**
 * What the deposit worker last reported (src/workers/deposits.js), for the back office: when its last check finished,
 * the chain head it saw, its last error, and whether the live WebSocket feed is connected (null when not configured).
 */
export async function recordDepositStatus(db, status) {
  await db.query(
    'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [STATUS, JSON.stringify({ ...status, at: new Date().toISOString() })],
  );
}

/** A check that has not finished for this long means the watcher is stopped or far behind. */
export const DEPOSIT_STALE_MS = 5 * 60_000;
/** More blocks than this between the chain and the watcher is a backlog members notice (about 10 minutes on BSC). */
export const DEPOSIT_BEHIND_BLOCKS = 1_000;

/**
 * The deposit watcher's health for the back office: the worker's last report, how far it is behind, and a warning in
 * plain words when members' deposits are not being credited promptly (null when all is well).
 */
export async function depositStatus(db, now = Date.now(), { expectAlli = false } = {}) {
  const [rows] = await db.query('SELECT name, value FROM worker_state WHERE name IN (?, ?)', [STATUS, CURSOR]);
  const by = Object.fromEntries(rows.map((r) => [r.name, r.value]));
  if (!by[STATUS]) {
    return { reported: false, warning: 'The deposit watcher has not reported yet. Start allirun-deposits on the server, or deposits are not credited.' };
  }
  const s = JSON.parse(by[STATUS]);
  const [[rc]] = await db.query("SELECT value FROM worker_state WHERE name = 'deposits.reconcile'");
  const check = rc ? JSON.parse(rc.value) : null;
  const okAt = s.okAt ? Date.parse(s.okAt) : null;
  const scannedTo = by[CURSOR] != null ? Number(by[CURSOR]) : null;
  const behind = s.head != null && scannedTo != null ? Math.max(0, s.head - s.confirmations - scannedTo) : null;
  let warning = null;
  if (s.error && (!okAt || now - okAt > DEPOSIT_STALE_MS)) {
    warning = `Deposits are not being credited: the deposit watcher keeps failing (${s.error})`;
  } else if (!okAt || now - okAt > DEPOSIT_STALE_MS) {
    warning = `Deposits are not being credited promptly: the deposit watcher has not finished a check since ${okAt ? new Date(okAt).toISOString() : 'it started'}. It is stopped, or far behind.`;
  } else if (behind != null && behind > DEPOSIT_BEHIND_BLOCKS) {
    warning = `The deposit watcher is ${behind.toLocaleString('en-US')} blocks behind the chain. Deposits in that time are credited when it catches up.`;
  } else if (expectAlli && !(s.tokens ?? []).includes('ALLI')) {
    // The web server knows the ALLI token but the running watcher does not look for it: it was started before ALLI deposits
    // were added (a deploy does not restart it without --workers), or it has no ALLI_ADDRESS.
    warning = 'The deposit watcher is not watching ALLI deposits, so ALLI sent to deposit addresses is not credited. Restart it on the server: pm2 restart allirun-deposits (and check ALLI_ADDRESS is set in .env).';
  }
  // The deposit check found tokens at deposit addresses that no transfer explains: staff must look (they are not swept).
  if (!warning && check?.unexplained?.length) {
    const list = check.unexplained.slice(0, 5).map((x) => `${x.username ? `@${x.username}` : x.email} ${x.difference} ${x.token}`).join(', ');
    warning = `${check.unexplained.length} deposit address${check.unexplained.length === 1 ? ' holds' : 'es hold'} more than was credited, and no transfer the deposit check could read explains it (${list}${check.unexplained.length > 5 ? ', …' : ''}). They are not swept. Find the transfer on BscScan and credit it with Credit a missed deposit.`;
  }
  return {
    reconcile: check ? { at: check.at, checked: check.checked, credited: check.credited?.length ?? 0, unexplained: check.unexplained ?? [] } : null,
    reported: true, tokens: s.tokens ?? null, at: s.at, okAt: s.okAt ?? null, error: s.error ?? null, head: s.head ?? null, scannedTo, behind,
    live: s.live ?? null, warning,
    liveNote: s.live === false ? 'The live deposit feed is disconnected; deposits are credited by the slower backstop check until it reconnects.' : null,
  };
}

async function getCursor(db, startBlock) {
  const [[row]] = await db.query('SELECT value FROM worker_state WHERE name = ?', [CURSOR]);
  return row ? Number(row.value) : startBlock - 1;
}

async function setCursor(db, block) {
  await db.query(
    'INSERT INTO worker_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [CURSOR, String(block)],
  );
}

/**
 * Credits one on-chain USDT transfer. The unique (tx_hash, log_index) key makes this
 * idempotent: a log seen twice (restart, overlapping scan) is credited once.
 * Returns true if it was newly credited.
 */
export async function creditDeposit(db, { userId, txHash, logIndex, blockNumber, from, amount }) {
  if (amount <= 0n) return false;
  return withTx(db, async (conn) => {
    const [res] = await conn.query(
      `INSERT IGNORE INTO deposits (user_id, tx_hash, log_index, block_number, from_address, amount)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, txHash.toLowerCase(), logIndex, blockNumber, from, fromUnits(amount)],
    );
    if (res.affectedRows === 0) return false;
    await post(conn, { userId, amount, kind: 'deposit', refType: 'deposit', refId: Number(res.insertId) });
    const n = Number(fromUnits(amount)).toLocaleString('en-US', { maximumFractionDigits: 6 });
    await notify(conn, userId, {
      kind: 'deposit', title: `${n} USDT deposit received`,
      body: `${n} USDT arrived at your deposit address and is in your ALLI APP balance.`,
      link: '/account/balance', cta: 'See your balance',
    });
    return true;
  });
}

/**
 * Credits one on-chain ALLI transfer into a member's deposit address to the ALLI they hold in ALLI APP
 * (users.alli_balance, with an alli_entries 'deposit' row), under the member's row lock. Idempotent like
 * creditDeposit: one credit per (tx_hash, log_index). Returns true if it was newly credited.
 */
export async function creditAlliDeposit(db, { userId, txHash, logIndex, blockNumber, from, amount }) {
  if (amount <= 0n) return false;
  return withTx(db, async (conn) => {
    const [res] = await conn.query(
      `INSERT IGNORE INTO alli_deposits (user_id, tx_hash, log_index, block_number, from_address, amount)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, txHash.toLowerCase(), logIndex, blockNumber, from, fromUnits(amount)],
    );
    if (res.affectedRows === 0) return false;
    const [[u]] = await conn.query('SELECT alli_balance FROM users WHERE id = ? FOR UPDATE', [userId]);
    const after = toUnits(u.alli_balance) + amount;
    await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [fromUnits(after), userId]);
    await conn.query(
      'INSERT INTO alli_entries (user_id, kind, amount, balance_after, alli_deposit_id) VALUES (?, ?, ?, ?, ?)',
      [userId, 'deposit', fromUnits(amount), fromUnits(after), Number(res.insertId)],
    );
    const n = Number(fromUnits(amount)).toLocaleString('en-US', { maximumFractionDigits: 6 });
    await notify(conn, userId, {
      kind: 'deposit', title: `${n} ALLI deposit received`,
      body: `${n} ALLI arrived at your deposit address and is in your ALLI balance.`,
      link: '/wallet/alli', cta: 'See your ALLI',
    });
    return true;
  });
}

/** The tokens deposits are credited in: USDT always, ALLI when this network has an ALLI contract. */
export function depositTokens(chain) {
  return [chain.usdtAddress, chain.alliAddress].filter(Boolean);
}

/** The names of those tokens, for the status the watcher reports: ['USDT'] or ['USDT', 'ALLI']. */
export function depositTokenNames(chain) {
  return ['USDT', ...(chain.alliAddress ? ['ALLI'] : [])];
}

/** `address` for an eth_getLogs / eth_subscribe filter: one token, or a list (one call for both, no extra RPC cost). */
export function tokenFilterAddress(chain) {
  const t = depositTokens(chain);
  return t.length === 1 ? t[0] : t;
}

/** Credits one Transfer log into a member's deposit address in the token it moved; false for any other token. */
function creditTokenTransfer(db, chain, lg, row) {
  const token = String(lg.address ?? '').toLowerCase();
  if (token === chain.usdtAddress.toLowerCase()) return creditDeposit(db, row);
  if (chain.alliAddress && token === chain.alliAddress.toLowerCase()) return creditAlliDeposit(db, row);
  return Promise.resolve(false);
}

const tokenName = (chain, lg) =>
  chain.alliAddress && String(lg.address ?? '').toLowerCase() === chain.alliAddress.toLowerCase() ? 'ALLI' : 'USDT';

/**
 * Scans confirmed blocks since the last run for USDT and ALLI transfers into user deposit addresses.
 * `provider` needs getBlockNumber() and getLogs(filter) — an ethers JsonRpcProvider in production.
 * Returns { from, to, credited, head } or null when there is nothing new to scan (`seen.head` is set either way).
 */
export async function scanDeposits({ db, provider, chain, log = console, seen = {} }) {
  const head = await provider.getBlockNumber();
  seen.head = head; // for the worker's status report, also when there is nothing new to scan
  const safeHead = head - chain.confirmations;
  const last = await getCursor(db, chain.startBlock || safeHead);
  if (safeHead <= last) return null;

  const [users] = await db.query('SELECT id, deposit_address FROM users WHERE deposit_address IS NOT NULL');
  const byAddress = new Map(users.map((u) => [u.deposit_address, u.id]));
  const addrTopics = users.map((u) => zeroPadValue(u.deposit_address, 32));

  let credited = 0;
  let from = last + 1;
  let chunk = Math.max(1, Math.min(chain.blockChunk, acceptedChunk));
  const acceptedBefore = acceptedChunk;
  let rangeCapSeen = acceptedChunk !== Infinity; // a smaller range already worked: refusals are the range
  while (from <= safeHead) {
    const to = Math.min(from + chunk - 1, safeHead);
    try {
      credited += await scanRange({ db, provider, chain, from, to, addrTopics, byAddress, log });
    } catch (err) {
      if (!isRangeLimitError(err)) throw err;
      if (chunk <= 1) {
        acceptedChunk = acceptedBefore; // the provider refuses everything now; do not remember a range of one block
        throw refusesLogs(err, from);
      }
      if (!rangeCapSeen) {
        // A refusal that looks like a range cap may be the provider refusing eth_getLogs altogether, or a used-up plan.
        // One block tells them apart: if that is refused too, shrinking the range cannot help, so stop and say why
        // (rather than asking for ever-smaller ranges and remembering a range of one block). Checked once per scan.
        try {
          credited += await scanRange({ db, provider, chain, from, to: from, addrTopics, byAddress, log });
        } catch (e) {
          throw isRangeLimitError(e) ? refusesLogs(e, from) : e;
        }
        await setCursor(db, from);
        from += 1;
        rangeCapSeen = true;
      }
      // It is the range: ask for half and carry on. A deposit credited before the refusal is not credited twice (one
      // row per transaction and log index).
      chunk = Math.max(1, Math.floor(chunk / 2));
      acceptedChunk = chunk;
      log.warn?.({ chunk }, 'the RPC refused the block range; scanning in smaller ranges');
      continue;
    }
    // Only advance after the whole range is processed, so a crash re-scans rather than skips.
    await setCursor(db, to);
    from = to + 1;
  }
  return { from: last + 1, to: safeHead, credited, head };
}

/** USDT and ALLI transfers into deposit addresses in blocks `from`..`to`, credited; returns how many were new. */
async function scanRange({ db, provider, chain, from, to, addrTopics, byAddress, log }) {
  let credited = 0;
  for (let i = 0; i < addrTopics.length; i += ADDRESS_BATCH) {
    const logs = await provider.getLogs({
      address: tokenFilterAddress(chain),
      fromBlock: from,
      toBlock: to,
      topics: [TRANSFER_TOPIC, null, addrTopics.slice(i, i + ADDRESS_BATCH)],
    });
    for (const lg of logs) {
      const toAddr = topicToAddress(lg.topics[2]);
      const userId = byAddress.get(toAddr);
      if (!userId) continue;
      const ok = await creditTokenTransfer(db, chain, lg, {
        userId,
        txHash: lg.transactionHash,
        logIndex: lg.index ?? lg.logIndex,
        blockNumber: lg.blockNumber,
        from: topicToAddress(lg.topics[1]),
        amount: BigInt(lg.data),
      });
      if (ok) {
        credited++;
        log.info?.({ userId, tx: lg.transactionHash, amount: fromUnits(BigInt(lg.data)), token: tokenName(chain, lg) }, 'deposit credited');
      }
    }
  }
  return credited;
}

/**
 * Credits the USDT and ALLI a single transaction sent to member deposit addresses, found by its hash
 * (scripts/credit-deposit.js).
 * For a deposit the watcher has not reached yet, e.g. while it catches up through a long backlog on a provider that
 * allows only a few blocks per eth_getLogs. It reads the transaction receipt, which providers do not cap.
 *
 * Safe to run more than once and alongside the watcher: credits are one per (transaction, log index), so the watcher
 * skips this deposit when it reaches the block. Only USDT and ALLI Transfer logs into a member's deposit address count,
 * and only once the transaction has the same confirmations the watcher waits for. Without `confirm` it reports and
 * changes nothing. Returns { blockNumber, confirmations, transfers: [{ userId, email, to, from, amount, token, credited }] }.
 */
export async function creditDepositTx({ db, provider, chain, txHash, confirm = false, actorId = null }) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash ?? ''))) throw new Error('Give the transaction hash: 0x followed by 64 hex characters.');
  const receipt = await provider.getTransactionReceipt(txHash);
  if (!receipt) {
    throw Object.assign(new Error('This transaction was not found on the chain (yet). Check the hash, and that BSC_RPC_URL is BNB Smart Chain mainnet.'), { code: 'NOT_FOUND' });
  }
  if (Number(receipt.status) !== 1) throw new Error('This transaction failed on chain; it moved no tokens.');
  const head = await provider.getBlockNumber();
  const confirmations = head - Number(receipt.blockNumber) + 1;
  if (confirmations < chain.confirmations) {
    throw Object.assign(
      new Error(`This transaction has ${confirmations} confirmations; deposits are credited after ${chain.confirmations}. Try again in a minute.`),
      { code: 'NOT_CONFIRMED', confirmations },
    );
  }

  const tokens = new Set(depositTokens(chain).map((a) => a.toLowerCase()));
  const transfers = [];
  for (const lg of receipt.logs) {
    if (!tokens.has(String(lg.address).toLowerCase()) || lg.topics?.[0] !== TRANSFER_TOPIC || lg.topics.length !== 3) continue;
    const to = topicToAddress(lg.topics[2]);
    const [[user]] = await db.query('SELECT id, email FROM users WHERE deposit_address = ?', [to]);
    if (!user) continue;
    const amount = BigInt(lg.data);
    const t = {
      userId: Number(user.id), email: user.email, to, from: topicToAddress(lg.topics[1]), amount: fromUnits(amount), token: tokenName(chain, lg), credited: false,
    };
    if (confirm) {
      t.credited = await creditTokenTransfer(db, chain, lg, {
        userId: t.userId, txHash: receipt.hash, logIndex: lg.index ?? lg.logIndex, blockNumber: Number(receipt.blockNumber), from: t.from, amount,
      });
    }
    transfers.push(t);
  }
  if (confirm && transfers.some((t) => t.credited)) {
    await audit(db, { actorId, action: 'deposits.credit_tx', details: { txHash: receipt.hash, credited: transfers.filter((t) => t.credited).map((t) => ({ userId: t.userId, amount: t.amount, token: t.token })) } });
  }
  return { blockNumber: Number(receipt.blockNumber), confirmations, transfers };
}

/**
 * Finds ALLI that was sent to member deposit addresses in blocks `fromBlock`..`toBlock` and was never recorded (for
 * example ALLI sent before the watcher looked for ALLI, whose blocks it had already passed). Credits each one to the
 * member the same way the watcher does (one row per transaction and log index, so nothing is credited twice and it is
 * safe to re-run), but only with `confirm`; without it, it only reports. The watcher's own cursor is not touched.
 * Returns { from, to, found: [{ userId, email, from, amount, txHash, blockNumber, alreadyCredited, credited }] }.
 */
export async function backfillAlliDeposits({ db, provider, chain, fromBlock, toBlock = null, confirm = false, log = console, onProgress = null }) {
  if (!chain.alliAddress) throw new Error('No ALLI contract is set (ALLI_ADDRESS).');
  const head = await provider.getBlockNumber();
  const safeHead = head - chain.confirmations;
  const to = Math.min(toBlock ?? safeHead, safeHead);
  const [users] = await db.query('SELECT id, email, deposit_address FROM users WHERE deposit_address IS NOT NULL');
  const byAddress = new Map(users.map((u) => [u.deposit_address, u]));
  const addrTopics = users.map((u) => zeroPadValue(u.deposit_address, 32));
  const found = [];
  let chunk = Math.max(1, chain.blockChunk);
  let start = fromBlock;
  while (start <= to) {
    const end = Math.min(start + chunk - 1, to);
    try {
      for (let i = 0; i < addrTopics.length; i += ADDRESS_BATCH) {
        const logs = await provider.getLogs({
          address: chain.alliAddress, fromBlock: start, toBlock: end,
          topics: [TRANSFER_TOPIC, null, addrTopics.slice(i, i + ADDRESS_BATCH)],
        });
        for (const lg of logs) {
          const user = byAddress.get(topicToAddress(lg.topics[2]));
          if (!user) continue;
          const logIndex = lg.index ?? lg.logIndex;
          const amount = BigInt(lg.data);
          const [[had]] = await db.query('SELECT id FROM alli_deposits WHERE tx_hash = ? AND log_index = ?', [lg.transactionHash.toLowerCase(), logIndex]);
          const row = {
            userId: Number(user.id), email: user.email, from: topicToAddress(lg.topics[1]), amount: fromUnits(amount),
            txHash: lg.transactionHash, blockNumber: lg.blockNumber, alreadyCredited: !!had, credited: false,
          };
          if (confirm && !had) {
            row.credited = await creditAlliDeposit(db, { userId: row.userId, txHash: lg.transactionHash, logIndex, blockNumber: lg.blockNumber, from: row.from, amount });
          }
          found.push(row);
        }
      }
    } catch (err) {
      if (!isRangeLimitError(err) || chunk <= 1) throw err;
      chunk = Math.max(1, Math.floor(chunk / 2));
      log.warn?.({ chunk }, 'the RPC refused the block range; scanning in smaller ranges');
      continue;
    }
    start = end + 1;
    onProgress?.({ block: end, to, found: found.length });
  }
  if (confirm && found.some((f) => f.credited)) {
    await audit(db, { actorId: null, action: 'deposits.backfill_alli', details: { fromBlock, toBlock: to, credited: found.filter((f) => f.credited).map((f) => ({ userId: f.userId, amount: f.amount, txHash: f.txHash })) } });
  }
  return { from: fromBlock, to, found };
}

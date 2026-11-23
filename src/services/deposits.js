import { id as keccakId, zeroPadValue, getAddress } from 'ethers';
import { withTx } from '../db.js';
import { fromUnits } from '../lib/money.js';
import { post } from './ledger.js';
import { notify } from './notify.js';

export const TRANSFER_TOPIC = keccakId('Transfer(address,address,uint256)');
const CURSOR = 'deposits.last_block';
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
  return /limit exceeded|block range|range (is )?too|too (large|wide|many)|exceed|more than \d+ results/i.test(text);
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
      body: `${n} USDT arrived at your deposit address and is in your ALLI Run balance.`,
      link: '/account/balance', cta: 'See your balance',
    });
    return true;
  });
}

/**
 * Scans confirmed blocks since the last run for USDT transfers into user deposit addresses.
 * `provider` needs getBlockNumber() and getLogs(filter) — an ethers JsonRpcProvider in production.
 * Returns { from, to, credited } or null when there is nothing new to scan.
 */
export async function scanDeposits({ db, provider, chain, log = console }) {
  const head = await provider.getBlockNumber();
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
  return { from: last + 1, to: safeHead, credited };
}

/** USDT transfers into deposit addresses in blocks `from`..`to`, credited; returns how many were new. */
async function scanRange({ db, provider, chain, from, to, addrTopics, byAddress, log }) {
  let credited = 0;
  for (let i = 0; i < addrTopics.length; i += ADDRESS_BATCH) {
    const logs = await provider.getLogs({
      address: chain.usdtAddress,
      fromBlock: from,
      toBlock: to,
      topics: [TRANSFER_TOPIC, null, addrTopics.slice(i, i + ADDRESS_BATCH)],
    });
    for (const lg of logs) {
      const toAddr = topicToAddress(lg.topics[2]);
      const userId = byAddress.get(toAddr);
      if (!userId) continue;
      const ok = await creditDeposit(db, {
        userId,
        txHash: lg.transactionHash,
        logIndex: lg.index ?? lg.logIndex,
        blockNumber: lg.blockNumber,
        from: topicToAddress(lg.topics[1]),
        amount: BigInt(lg.data),
      });
      if (ok) {
        credited++;
        log.info?.({ userId, tx: lg.transactionHash, amount: fromUnits(BigInt(lg.data)) }, 'deposit credited');
      }
    }
  }
  return credited;
}

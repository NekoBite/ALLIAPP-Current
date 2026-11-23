import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, zeroPadValue, toBeHex } from 'ethers';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentTreasury, setInitialTreasury } from '../src/services/treasury.js';
import { scanDeposits, creditDepositTx, TRANSFER_TOPIC, isRangeLimitError, resetDepositChunk } from '../src/services/deposits.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

async function superadminSession() {
  const id = await makeUser(t, { email: 'root@x.com', username: 'rootadmin' });
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE id = ?", [id]);
  const { cookie } = await login(t, 'root@x.com');
  return { id, cookie };
}

test('treasury change: needs the new wallet\'s signature, then waits before taking effect', async () => {
  await setInitialTreasury(t.db, '0x000000000000000000000000000000000000dEaD');
  // Pretend the initial treasury was set days ago, so the fast-forwarded change below is newer.
  await t.db.query('UPDATE treasury_changes SET effective_at = UTC_TIMESTAMP() - INTERVAL 7 DAY');
  const sa = await superadminSession();
  const newWallet = Wallet.createRandom();
  const call = (url, payload) => t.app.inject({ method: 'POST', url, headers: { cookie: sa.cookie }, payload });

  const ch = (await call('/api/admin/treasury/challenge', { address: newWallet.address })).json();
  assert.match(ch.message, new RegExp(newWallet.address));

  // Signed by a different wallet -> refused
  const wrongSig = await Wallet.createRandom().signMessage(ch.message);
  let r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: wrongSig });
  assert.equal(r.statusCode, 400);

  const sig = await newWallet.signMessage(ch.message);

  r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: sig });
  assert.equal(r.statusCode, 200, r.body);
  const changeId = r.json().id;

  // Still the old address during the waiting period, and every superadmin was emailed.
  assert.equal((await currentTreasury(t.db)).address, '0x000000000000000000000000000000000000dEaD');
  assert.ok(t.sent.some((m) => m.to === 'root@x.com' && /treasury address change requested/.test(m.subject)));

  // Nonce is single-use
  r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: sig });
  assert.equal(r.statusCode, 400);

  // Fast-forward past the delay
  await t.db.query('UPDATE treasury_changes SET effective_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [changeId]);
  assert.equal((await currentTreasury(t.db)).address, newWallet.address);
});

test('a pending treasury change can be cancelled', async () => {
  const { cookie } = await staffLogin(t, 'root@x.com', { role: 'superadmin' });
  const w = Wallet.createRandom();
  const call = (url, payload) => t.app.inject({ method: 'POST', url, headers: { cookie }, payload });
  const ch = (await call('/api/admin/treasury/challenge', { address: w.address })).json();
  const r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: await w.signMessage(ch.message) });
  const before = (await currentTreasury(t.db)).address;
  assert.equal((await call(`/api/admin/treasury/${r.json().id}/cancel`)).statusCode, 200);
  await t.db.query('UPDATE treasury_changes SET effective_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [r.json().id]);
  assert.equal((await currentTreasury(t.db)).address, before);
});

test('admins (non-super) cannot touch the treasury', async () => {
  const id = await makeUser(t, { email: 'mid@x.com', username: 'midadmin' });
  const { cookie } = await staffLogin(t, 'mid@x.com');
  const r = await t.app.inject({ method: 'POST', url: '/api/admin/treasury/challenge', headers: { cookie }, payload: { address: Wallet.createRandom().address } });
  assert.equal(r.statusCode, 403);
});

test('deposit scanner credits USDT transfers to user addresses exactly once', async () => {
  const userId = await makeUser(t, { email: 'dep@x.com', username: 'depositor' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [userId]);
  const stranger = Wallet.createRandom().address;
  const sender = Wallet.createRandom().address;

  const mkLog = (to, amount, txHash, index, blockNumber) => ({
    transactionHash: txHash, index, blockNumber,
    topics: [TRANSFER_TOPIC, zeroPadValue(sender, 32), zeroPadValue(to, 32)],
    data: toBeHex(amount, 32),
  });
  const logs = [
    mkLog(u.deposit_address, 30n * 10n ** 18n, `0x${'a'.repeat(64)}`, 0, 105),
    mkLog(stranger, 99n * 10n ** 18n, `0x${'b'.repeat(64)}`, 1, 105),
  ];
  let head = 120;
  const provider = {
    async getBlockNumber() { return head; },
    async getLogs(f) {
      const wanted = new Set(f.topics[2]);
      return logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock && wanted.has(l.topics[2]));
    },
  };
  const chain = { ...t.cfg.chain, confirmations: 10, startBlock: 100, blockChunk: 3 };

  const r1 = await scanDeposits({ db: t.db, provider, chain, log: {} });
  assert.deepEqual([r1.from, r1.to, r1.credited], [100, 110, 1]);
  assert.equal(await balance(t, userId), '30.000000000000000000');

  // Re-scanning the same range (e.g. after a crash before the cursor saved) must not double-credit.
  await t.db.query("UPDATE worker_state SET value = '99' WHERE name = 'deposits.last_block'");
  const r2 = await scanDeposits({ db: t.db, provider, chain, log: {} });
  assert.equal(r2.credited, 0);
  assert.equal(await balance(t, userId), '30.000000000000000000');

  // Nothing new until more blocks are confirmed.
  assert.equal(await scanDeposits({ db: t.db, provider, chain, log: {} }), null);
  head = 125;
  assert.deepEqual((await scanDeposits({ db: t.db, provider, chain, log: {} })).from, 111);
});

test('deposit scanner: a provider that caps the block range is asked for smaller ranges, and the deposit still lands', async () => {
  resetDepositChunk();
  const userId = await makeUser(t, { email: 'capped@x.com', username: 'capped' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [userId]);
  const sender = Wallet.createRandom().address;
  const log = {
    transactionHash: `0x${'c'.repeat(64)}`, index: 3, blockNumber: 5_370,
    topics: [TRANSFER_TOPIC, zeroPadValue(sender, 32), zeroPadValue(u.deposit_address, 32)],
    data: toBeHex(12n * 10n ** 18n, 32),
  };
  const asked = [];
  // Like the live provider: eth_getLogs over more than 100 blocks fails with -32005 "limit exceeded".
  const provider = {
    async getBlockNumber() { return 6_015; },
    async getLogs(f) {
      asked.push(f.toBlock - f.fromBlock + 1);
      if (f.toBlock - f.fromBlock + 1 > 100) {
        throw Object.assign(new Error('could not coalesce error'), { code: 'UNKNOWN_ERROR', error: { code: -32005, message: 'limit exceeded' } });
      }
      const wanted = new Set(f.topics[2]);
      return log.blockNumber >= f.fromBlock && log.blockNumber <= f.toBlock && wanted.has(log.topics[2]) ? [log] : [];
    },
  };
  await t.db.query("REPLACE INTO worker_state (name, value) VALUES ('deposits.last_block', '5000')");
  const chain = { ...t.cfg.chain, confirmations: 15, blockChunk: 1000 };
  const r = await scanDeposits({ db: t.db, provider, chain, log: {} });
  assert.deepEqual([r.from, r.to, r.credited], [5_001, 6_000, 1]);
  assert.equal(await balance(t, userId), '12.000000000000000000');
  // After the first refusal, one block is tried to tell a range cap from a provider that refuses eth_getLogs.
  assert.deepEqual(asked.slice(0, 5), [1000, 1, 500, 250, 125], 'halves until the provider accepts');
  assert.ok(asked.slice(5).every((n) => n <= 100));
  const [[cursor]] = await t.db.query("SELECT value FROM worker_state WHERE name = 'deposits.last_block'");
  assert.equal(Number(cursor.value), 6_000);

  // The next poll starts at the size that worked, not at 1000 again.
  asked.length = 0;
  const later = { ...provider, async getBlockNumber() { return 6_215; } };
  await scanDeposits({ db: t.db, provider: later, chain, log: {} });
  assert.ok(asked.every((n) => n <= 100), asked.join(','));

  // Other errors are not mistaken for a range cap.
  assert.equal(isRangeLimitError(new Error('connection refused')), false);
  assert.equal(isRangeLimitError({ message: 'query returned more than 10000 results' }), true);
  resetDepositChunk();
});

test('deposit scanner: a provider that refuses eth_getLogs even for one block stops with a clear error and keeps its range', async () => {
  resetDepositChunk();
  const asked = [];
  // Like the live provider on 23 Nov: -32005 "limit exceeded" for any range, one block included.
  const refusing = {
    async getBlockNumber() { return 7_015; },
    async getLogs(f) {
      asked.push(f.toBlock - f.fromBlock + 1);
      throw Object.assign(new Error('could not coalesce error'), { code: 'UNKNOWN_ERROR', error: { code: -32005, message: 'limit exceeded' } });
    },
  };
  await t.db.query("REPLACE INTO worker_state (name, value) VALUES ('deposits.last_block', '6500')");
  const chain = { ...t.cfg.chain, confirmations: 15, blockChunk: 1000 };
  await assert.rejects(scanDeposits({ db: t.db, provider: refusing, chain, log: {} }), (err) => {
    assert.equal(err.code, 'RPC_REFUSES_GETLOGS');
    assert.match(err.message, /even for one block .*limit exceeded.*BSC_RPC_URL/s);
    return true;
  });
  assert.deepEqual(asked, [500, 1], 'two requests, not a halving down to one block');
  const [[cursor]] = await t.db.query("SELECT value FROM worker_state WHERE name = 'deposits.last_block'");
  assert.equal(Number(cursor.value), 6_500, 'nothing skipped');

  // Once the provider works again, the scan uses the full range: the refusal was not remembered as a cap.
  asked.length = 0;
  const working = { async getBlockNumber() { return 7_015; }, async getLogs(f) { asked.push(f.toBlock - f.fromBlock + 1); return []; } };
  const r = await scanDeposits({ db: t.db, provider: working, chain, log: {} });
  assert.deepEqual([r.from, r.to], [6_501, 7_000]);
  assert.deepEqual(asked, [500]);

  // A provider that capped the range earlier and then refuses everything (plan used up) also stops, and the range it
  // accepted before is kept: it is not left asking for one block at a time once it works again.
  const capped = (headBlock) => ({
    async getBlockNumber() { return headBlock; },
    async getLogs(f) {
      asked.push(f.toBlock - f.fromBlock + 1);
      if (f.toBlock - f.fromBlock + 1 > 100) throw Object.assign(new Error('x'), { error: { code: -32005, message: 'limit exceeded' } });
      return [];
    },
  });
  await scanDeposits({ db: t.db, provider: capped(7_515), chain, log: {} });
  await assert.rejects(scanDeposits({ db: t.db, provider: { ...refusing, async getBlockNumber() { return 8_015; } }, chain, log: {} }), { code: 'RPC_REFUSES_GETLOGS' });
  asked.length = 0;
  await scanDeposits({ db: t.db, provider: capped(8_015), chain, log: {} });
  assert.ok(asked.length > 0 && asked.length <= 10 && asked.every((n) => n > 1 && n <= 100), asked.join(','));
  resetDepositChunk();
});

test('credit one deposit by transaction hash: dry run, credit, then the watcher and a second run skip it', async () => {
  resetDepositChunk();
  const userId = await makeUser(t, { email: 'bytx@x.com', username: 'bytx' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [userId]);
  const sender = Wallet.createRandom().address;
  const hash = `0x${'d'.repeat(64)}`;
  const usdt = t.cfg.chain.usdtAddress;
  const transfer = (token, to, amount, index) => ({
    address: token, index, transactionHash: hash, blockNumber: 9_000,
    topics: [TRANSFER_TOPIC, zeroPadValue(sender, 32), zeroPadValue(to, 32)], data: toBeHex(amount, 32),
  });
  const receipt = {
    hash, status: 1, blockNumber: 9_000,
    logs: [
      transfer(usdt.toLowerCase(), u.deposit_address, 25n * 10n ** 18n, 4), // the deposit
      transfer(usdt, Wallet.createRandom().address, 7n * 10n ** 18n, 5), // USDT to someone else
      transfer(Wallet.createRandom().address, u.deposit_address, 9n * 10n ** 18n, 6), // another token
    ],
  };
  let head = 9_005;
  const provider = {
    async getBlockNumber() { return head; },
    async getTransactionReceipt(h) { return h === hash ? receipt : null; },
    async getLogs(f) { return f.fromBlock <= 9_000 && f.toBlock >= 9_000 ? receipt.logs.filter((l) => l.address.toLowerCase() === usdt.toLowerCase()) : []; },
  };
  const chain = { ...t.cfg.chain, confirmations: 15 };

  await assert.rejects(creditDepositTx({ db: t.db, provider, chain, txHash: 'nope' }), /64 hex/);
  await assert.rejects(creditDepositTx({ db: t.db, provider, chain, txHash: `0x${'e'.repeat(64)}` }), /not found/);
  await assert.rejects(creditDepositTx({ db: t.db, provider, chain, txHash: hash }), /6 confirmations; deposits are credited after 15/);

  head = 9_100;
  const dry = await creditDepositTx({ db: t.db, provider, chain, txHash: hash });
  assert.deepEqual(dry.transfers.map((x) => [x.userId, x.amount, x.credited]), [[userId, '25', false]]);
  assert.equal(await balance(t, userId), '0.000000000000000000', 'a dry run credits nothing');

  const done = await creditDepositTx({ db: t.db, provider, chain, txHash: hash, confirm: true });
  assert.deepEqual(done.transfers.map((x) => x.credited), [true]);
  assert.equal(await balance(t, userId), '25.000000000000000000');
  assert.ok((await t.db.query("SELECT id FROM audit_log WHERE action = 'deposits.credit_tx'"))[0].length);

  const again = await creditDepositTx({ db: t.db, provider, chain, txHash: hash, confirm: true });
  assert.deepEqual(again.transfers.map((x) => x.credited), [false]);
  // The watcher reaching the block later does not credit it again.
  await t.db.query("REPLACE INTO worker_state (name, value) VALUES ('deposits.last_block', '8990')");
  const r = await scanDeposits({ db: t.db, provider, chain: { ...chain, blockChunk: 1000 }, log: {} });
  assert.equal(r.credited, 0);
  assert.equal(await balance(t, userId), '25.000000000000000000');

  // QuickNode's free-plan refusal is recognised as a range cap.
  assert.equal(isRangeLimitError({ error: { code: -32615, message: 'eth_getLogs is limited to a 5 range, upgrade from discover plan' } }), true);
  resetDepositChunk();
});

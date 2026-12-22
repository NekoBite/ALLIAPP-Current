import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, zeroPadValue, toBeHex } from 'ethers';
import { setup, makeUser, balance } from './helpers.js';
import { TRANSFER_TOPIC, depositStatus, recordDepositStatus, DEPOSIT_STALE_MS } from '../src/services/deposits.js';
import { startLiveDeposits } from '../src/services/liveDeposits.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A browser-style WebSocket to a fake RPC that answers subscribe/unsubscribe/blockNumber, unless told to go quiet. */
function fakeSockets() {
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.quiet = false;
      this.closed = false;
      sockets.push(this);
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const m = JSON.parse(raw);
      this.sent.push(m);
      if (this.quiet) return;
      const result = { eth_subscribe: `0xsub${m.id}`, eth_unsubscribe: true, eth_blockNumber: '0x1' }[m.method];
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) }), 0);
    }
    push(log) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: log } }) });
    }
    close() { this.closed = true; }
  }
  return { FakeWS, sockets };
}

const quietLog = { info() {}, warn() {}, error() {} };

test('live deposits: a pushed transfer is credited once it has its confirmations, and only once', async () => {
  const userId = await makeUser(t, { email: 'live@x.com', username: 'live' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [userId]);
  const usdt = t.cfg.chain.usdtAddress;
  const hash = `0x${'a'.repeat(64)}`;
  const lg = {
    address: usdt, index: 2, transactionHash: hash, blockNumber: 500, removed: false,
    topics: [TRANSFER_TOPIC, zeroPadValue(Wallet.createRandom().address, 32), zeroPadValue(u.deposit_address, 32)],
    data: toBeHex(25n * 10n ** 18n, 32),
  };
  let head = 502;
  let receipts = 0;
  const provider = {
    async getBlockNumber() { return head; },
    async getTransactionReceipt(h) { receipts++; return h === hash ? { hash, status: 1, blockNumber: 500, logs: [lg] } : null; },
  };
  const { FakeWS, sockets } = fakeSockets();
  const credited = [];
  const live = startLiveDeposits({
    db: t.db, url: 'wss://rpc.example/ws', chain: { ...t.cfg.chain, confirmations: 15 }, provider, log: quietLog,
    WebSocketImpl: FakeWS, refreshMs: 40, heartbeatMs: 10_000, retryMs: 15, reconnectMs: 20, onCredited: (r) => credited.push(r),
  });
  try {
    await until(() => live.status().connected, 'connected');
    const sub = sockets[0].sent.find((m) => m.method === 'eth_subscribe');
    assert.equal(sub.params[0], 'logs');
    assert.deepEqual(sub.params[1].address, [usdt, t.cfg.chain.alliAddress], 'USDT and ALLI in one subscription');
    assert.equal(sub.params[1].topics[0], TRANSFER_TOPIC);
    assert.ok(sub.params[1].topics[2].includes(zeroPadValue(u.deposit_address, 32)), 'watches the member\'s deposit address');

    // Pushed at 3 confirmations: not credited yet, retried until it has 15.
    sockets[0].push(lg);
    sockets[0].push(lg); // the same log twice: one credit attempt at a time
    await sleep(60);
    assert.equal(await balance(t, userId), '0.000000000000000000');
    head = 520;
    // onCredited runs just after the credit commits (and its audit row), so wait for it rather than for the balance.
    await until(() => credited.length === 1, 'the credit');
    assert.equal(await balance(t, userId), '25.000000000000000000');
    assert.deepEqual(credited[0].transfers.map((x) => x.credited), [true]);

    // Pushed again (a reconnect replays it): credited once only.
    sockets[0].push(lg);
    await until(() => credited.length === 2, 'the second attempt');
    assert.equal(await balance(t, userId), '25.000000000000000000');
    assert.deepEqual(credited[1].transfers.map((x) => x.credited), [false]);

    // A log dropped by a reorganisation is not even looked up.
    const before = receipts;
    sockets[0].push({ ...lg, transactionHash: `0x${'b'.repeat(64)}`, removed: true });
    await sleep(40);
    assert.equal(receipts, before);
  } finally {
    live.stop();
  }
});

test('live deposits: new members are watched, a dropped or silent socket reconnects and subscribes again', async () => {
  await makeUser(t, { email: 'watch1@x.com', username: 'watch1' });
  const { FakeWS, sockets } = fakeSockets();
  const provider = { async getBlockNumber() { return 1; }, async getTransactionReceipt() { return null; } };
  const live = startLiveDeposits({
    db: t.db, url: 'wss://rpc.example/ws', chain: t.cfg.chain, provider, log: quietLog, WebSocketImpl: FakeWS,
    refreshMs: 30, heartbeatMs: 40, requestTimeoutMs: 60, retryMs: 10, reconnectMs: 10,
  });
  const subscribed = (s) => s.sent.filter((m) => m.method === 'eth_subscribe');
  const watching = (s) => subscribed(s).at(-1)?.params[1].topics[2].length ?? 0;
  try {
    await until(() => live.status().connected, 'connected');
    const [[{ n }]] = await t.db.query('SELECT COUNT(*) AS n FROM users WHERE deposit_address IS NOT NULL');
    assert.equal(watching(sockets[0]), Number(n));

    // A member signs up: their address is added, the old subscription is removed after the new one is up.
    const id = await makeUser(t, { email: 'watch2@x.com', username: 'watch2' });
    const [[nu]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]);
    await until(() => watching(sockets[0]) === Number(n) + 1, 'the new address');
    assert.ok(subscribed(sockets[0]).at(-1).params[1].topics[2].includes(zeroPadValue(nu.deposit_address, 32)));
    await until(() => sockets[0].sent.some((m) => m.method === 'eth_unsubscribe'), 'the old subscription removed');

    // The connection closes: a new socket opens and subscribes again.
    sockets[0].onclose();
    await until(() => sockets.length === 2 && live.status().connected, 'reconnected');
    assert.equal(watching(sockets[1]), Number(n) + 1);

    // The RPC goes silent: the heartbeat gets no answer, the socket is dropped and reopened.
    sockets[1].quiet = true;
    await until(() => sockets.length === 3 && live.status().connected, 'reconnected after silence');
    assert.equal(sockets[1].closed, true);
  } finally {
    live.stop();
  }
  const count = sockets.length;
  await sleep(60);
  assert.equal(sockets.length, count, 'stopped: no more reconnects');
});

test('live deposits: a short drop raises no warning; a feed that stays down raises one', async () => {
  const { FakeWS, sockets } = fakeSockets();
  let down = false;
  // While `down`, a new socket closes instead of opening.
  class Flaky extends FakeWS {
    constructor(url) {
      super(url);
      if (down) {
        Object.defineProperty(this, 'onopen', { get: () => null, set() {} });
        setTimeout(() => this.onclose?.(), 0);
      }
    }
  }
  const warnings = [];
  const log = { info() {}, error() {}, warn: (o, m) => warnings.push(m) };
  const provider = { async getBlockNumber() { return 1; }, async getTransactionReceipt() { return null; } };
  const live = startLiveDeposits({
    db: t.db, url: 'wss://rpc.example/ws', chain: t.cfg.chain, provider, log, WebSocketImpl: Flaky,
    reconnectMs: 10, outageMs: 150,
  });
  try {
    await until(() => live.status().connected, 'connected');
    sockets[0].onclose();
    await until(() => live.status().connected, 'reconnected');
    await sleep(250);
    assert.deepEqual(warnings, []);

    down = true;
    sockets.at(-1).onclose();
    await sleep(500);
    assert.deepEqual(warnings, ['live deposits: still disconnected']);
  } finally {
    live.stop();
  }
});

test('deposit status: warns in plain words when deposits are not being credited promptly', async () => {
  await t.db.query("DELETE FROM worker_state WHERE name IN ('deposits.status', 'deposits.last_block')");
  assert.match((await depositStatus(t.db)).warning, /has not reported yet/);

  await t.db.query("REPLACE INTO worker_state (name, value) VALUES ('deposits.last_block', '1000')");
  const ok = new Date().toISOString();
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: true });
  let s = await depositStatus(t.db);
  assert.equal(s.warning, null);
  assert.equal(s.behind, 5);
  assert.equal(s.liveNote, null);

  // Live feed down: only a note; the backstop still credits.
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: false });
  s = await depositStatus(t.db);
  assert.equal(s.warning, null);
  assert.match(s.liveNote, /disconnected/);

  // Far behind.
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 500_000, confirmations: 15, live: true });
  assert.match((await depositStatus(t.db)).warning, /498,985 blocks behind/);

  // Failing for longer than a few minutes (a single failed poll right after a good one is not yet a warning).
  await recordDepositStatus(t.db, { okAt: ok, error: 'limit exceeded', head: null, confirmations: 15, live: null });
  assert.equal((await depositStatus(t.db)).warning, null);
  assert.match((await depositStatus(t.db, Date.now() + DEPOSIT_STALE_MS + 1000)).warning, /keeps failing \(limit exceeded\)/);

  // No check has finished for a while (stopped, or one long catch-up).
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: null });
  assert.match((await depositStatus(t.db, Date.now() + DEPOSIT_STALE_MS + 1000)).warning, /has not finished a check since/);
});

test('deposit status: warns when the running watcher is not watching ALLI although the server knows the ALLI token', async () => {
  await t.db.query("REPLACE INTO worker_state (name, value) VALUES ('deposits.last_block', '1000')");
  const ok = new Date().toISOString();
  // An old watcher reports no tokens at all; a current one reports USDT and ALLI.
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: true });
  assert.equal((await depositStatus(t.db)).warning, null, 'nothing to warn about when the server has no ALLI token');
  assert.match((await depositStatus(t.db, Date.now(), { expectAlli: true })).warning, /not watching ALLI deposits.*pm2 restart allirun-deposits/);
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: true, tokens: ['USDT'] });
  assert.match((await depositStatus(t.db, Date.now(), { expectAlli: true })).warning, /not watching ALLI/);
  await recordDepositStatus(t.db, { okAt: ok, error: null, head: 1020, confirmations: 15, live: true, tokens: ['USDT', 'ALLI'] });
  const s = await depositStatus(t.db, Date.now(), { expectAlli: true });
  assert.equal(s.warning, null);
  assert.deepEqual(s.tokens, ['USDT', 'ALLI']);
});

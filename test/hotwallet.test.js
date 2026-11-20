import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { setup, makeUser } from './helpers.js';
import { setInitialTreasury } from '../src/services/treasury.js';
import { requestTransfer, cancelTransfer, processNextTransfer, recordWallets, walletsStatus } from '../src/services/hotwallet.js';
import { processNextPayout } from '../src/services/payouts.js';
import { saveSettings, currentSettings } from '../src/services/settings.js';
import { toUnits } from '../src/lib/money.js';

let t;
let admin;
const HOT = Wallet.createRandom().address;
const TREASURY = Wallet.createRandom().address;
const ALLI = Wallet.createRandom().address;
const USDT = Wallet.createRandom().address;
let txn = 0;

/** The hot wallet on an in-memory chain: BNB, USDT and ALLI balances, nonces, signed transactions and receipts. */
function fakeHot({ bnb = '1', usdt = '0', alli = '0' } = {}) {
  const c = {
    head: 500, bal: { BNB: new Map(), USDT: new Map(), ALLI: new Map() }, latest: 0, pending: 0,
    txs: new Map(), receipts: new Map(), broadcasts: [],
  };
  c.bal.BNB.set(HOT, toUnits(bnb)); c.bal.USDT.set(HOT, toUnits(usdt)); c.bal.ALLI.set(HOT, toUnits(alli));
  const sign = (tx) => {
    const hash = keccak256(toUtf8Bytes(`tx-${++txn}`));
    const raw = `0xraw-${hash}`;
    c.txs.set(hash, { ...tx, raw });
    return { raw, hash };
  };
  const get = (tok, a) => c.bal[tok].get(a) ?? 0n;
  const hot = {
    address: HOT, usdtAddress: USDT, alliAddress: ALLI,
    getNativeBalance: async () => get('BNB', HOT),
    getUsdtBalance: async () => get('USDT', HOT),
    getAlliBalance: async () => get('ALLI', HOT),
    balancesOf: async (a) => ({ bnb: get('BNB', a), usdt: get('USDT', a), alli: get('ALLI', a) }),
    getBlockNumber: async () => c.head,
    getNonce: async (tag) => (tag === 'latest' ? c.latest : c.pending),
    signNative: async ({ to, value, nonce }) => sign({ token: 'BNB', to, amount: value, nonce }),
    signTransfer: async ({ to, amount, nonce, token }) => sign({ token: token === ALLI ? 'ALLI' : 'USDT', to, amount, nonce }),
    broadcast: async (raw) => { c.broadcasts.push(raw); c.pending += 1; },
    getReceipt: async (hash) => c.receipts.get(hash) ?? null,
  };
  c.mine = (hash, status = 1) => {
    const tx = c.txs.get(hash);
    c.receipts.set(hash, { status, blockNumber: c.head });
    c.latest = Math.max(c.latest, tx.nonce + 1);
    if (status === 1) {
      c.bal[tx.token].set(HOT, get(tx.token, HOT) - tx.amount);
      c.bal[tx.token].set(tx.to, get(tx.token, tx.to) + tx.amount);
    }
  };
  return { c, hot };
}

const opts = { confirmations: 2, minNative: toUnits('0.005') };
const cv = async () => (await currentSettings(t.db)).id;
const moveOf = async (id) => (await t.db.query('SELECT * FROM hot_wallet_transfers WHERE id = ?', [id]))[0][0];

before(async () => {
  t = await setup();
  const id = await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE id = ?", [id]);
  admin = { id, email: 'boss@x.com', role: 'superadmin', session_created_at: new Date() };
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query("UPDATE hot_wallet_transfers SET status = 'cancelled' WHERE status IN ('approved','sending')");
  await t.db.query("UPDATE withdrawals SET status = 'cancelled' WHERE status IN ('pending_review','approved','sending')");
  t.sent.length = 0;
});

test('a move needs a treasury, a superadmin with a recent sign-in, a known token and a positive amount', async () => {
  await assert.rejects(requestTransfer(t.ctx, admin, { token: 'USDT', amount: '5' }), /Set the treasury address first/);
  await setInitialTreasury(t.db, TREASURY);
  await assert.rejects(requestTransfer(t.ctx, { ...admin, role: 'admin' }, { token: 'USDT', amount: '5' }), /Only a superadmin/);
  await assert.rejects(requestTransfer(t.ctx, { ...admin, session_created_at: new Date(Date.now() - 3 * 3600_000) }, { token: 'USDT', amount: '5' }), /sign in again/);
  await assert.rejects(requestTransfer(t.ctx, admin, { token: 'DOGE', amount: '5' }), /Choose USDT, BNB or ALLI/);
  await assert.rejects(requestTransfer(t.ctx, admin, { token: 'USDT', amount: '0' }), /more than 0/);
  await assert.rejects(requestTransfer(t.ctx, admin, { token: 'USDT', amount: 'lots' }), /must be a number/);
});

test('USDT moves to the treasury: always the current treasury address, saved before broadcast, superadmins emailed', async () => {
  const { c, hot } = fakeHot({ usdt: '100' });
  const m = await requestTransfer(t.ctx, admin, { token: 'usdt', amount: '40' });
  assert.equal(m.to_address, TREASURY);
  assert.equal(m.status, 'approved');
  assert.ok(t.sent.some((x) => /40 USDT moving to the treasury/.test(x.subject)));

  let r = await processNextTransfer(t.ctx, hot, opts);
  assert.equal(r.action, 'broadcast');
  const row = await moveOf(m.id);
  assert.equal(row.status, 'sending');
  assert.ok(row.raw_tx && row.tx_hash);
  assert.equal(c.txs.get(row.tx_hash).to, TREASURY);

  r = await processNextTransfer(t.ctx, hot, opts);
  assert.equal(r.action, 'waiting', 'no receipt yet: the same transaction is broadcast again');
  assert.equal(c.broadcasts.at(-1), row.raw_tx);

  c.mine(row.tx_hash);
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'confirming');
  c.head += 2;
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'sent');
  assert.equal((await moveOf(m.id)).status, 'sent');
  assert.equal(c.bal.USDT.get(TREASURY), toUnits('40'));
});

test('USDT that approved withdrawals need never leaves the hot wallet', async () => {
  const { hot } = fakeHot({ usdt: '50' });
  const u = await makeUser(t, { email: 'w1@x.com', username: 'wone' });
  await t.db.query(
    "INSERT INTO withdrawals (user_id, to_address, amount, fee, net_amount, status, config_version_id) VALUES (?, ?, 30, 0, 30, 'approved', ?)",
    [u, Wallet.createRandom().address, await cv()],
  );
  const m = await requestTransfer(t.ctx, admin, { token: 'USDT', amount: '30' });
  const r = await processNextTransfer(t.ctx, hot, opts);
  assert.equal(r.action, 'failed');
  assert.match((await moveOf(m.id)).error, /approved withdrawals need/);
});

test('BNB moves keep the gas reserve; ALLI moves use the ALLI contract', async () => {
  const { c, hot } = fakeHot({ bnb: '0.1', alli: '1000' });
  const tooMuch = await requestTransfer(t.ctx, admin, { token: 'BNB', amount: '0.098' });
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'failed');
  assert.match((await moveOf(tooMuch.id)).error, /must keep 0.005 BNB/);

  const a = await requestTransfer(t.ctx, admin, { token: 'ALLI', amount: '250' });
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'broadcast');
  const row = await moveOf(a.id);
  assert.equal(c.txs.get(row.tx_hash).token, 'ALLI');
  c.mine(row.tx_hash); c.head += 2;
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'sent');
  assert.equal(c.bal.ALLI.get(TREASURY), toUnits('250'));
});

test('one hot-wallet transaction at a time: a move waits for a withdrawal being sent, and the other way round', async () => {
  const { c, hot } = fakeHot({ usdt: '100' });
  const u = await makeUser(t, { email: 'w2@x.com', username: 'wtwo' });
  await t.db.query(
    "INSERT INTO withdrawals (user_id, to_address, amount, fee, net_amount, status, raw_tx, tx_hash, tx_nonce, config_version_id) VALUES (?, ?, 5, 0, 5, 'sending', '0xraw', ?, 7, ?)",
    [u, Wallet.createRandom().address, keccak256(toUtf8Bytes('w-in-flight')), await cv()],
  );
  const m = await requestTransfer(t.ctx, admin, { token: 'USDT', amount: '10' });
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'waiting_hot_wallet');
  await t.db.query("UPDATE withdrawals SET status = 'cancelled' WHERE status = 'sending'");

  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'broadcast');
  await t.db.query(
    "INSERT INTO withdrawals (user_id, to_address, amount, fee, net_amount, status, config_version_id) VALUES (?, ?, 5, 0, 5, 'approved', ?)",
    [u, Wallet.createRandom().address, await cv()],
  );
  const p = await processNextPayout(t.ctx, { ...hot, address: HOT }, { confirmations: 2 });
  assert.equal(p.action, 'waiting_sweep', 'the withdrawal waits while the move holds the next nonce');
  const row = await moveOf(m.id);
  c.mine(row.tx_hash); c.head += 2;
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'sent');
});

test('a waiting move can be cancelled; a move to an old treasury address is never sent', async () => {
  const { hot } = fakeHot({ usdt: '100' });
  const m = await requestTransfer(t.ctx, admin, { token: 'USDT', amount: '1' });
  await cancelTransfer(t.ctx, admin, m.id);
  assert.equal((await moveOf(m.id)).status, 'cancelled');
  await assert.rejects(cancelTransfer(t.ctx, admin, m.id), /already being sent, or is finished/);

  const old = await requestTransfer(t.ctx, admin, { token: 'USDT', amount: '1' });
  await t.db.query('UPDATE hot_wallet_transfers SET to_address = ? WHERE id = ?', [Wallet.createRandom().address, old.id]);
  assert.equal((await processNextTransfer(t.ctx, hot, opts)).action, 'failed');
  assert.match((await moveOf(old.id)).error, /treasury address changed/);
});

test('balances of both wallets are recorded; low BNB on the hot wallet emails superadmins once, then re-arms', async () => {
  const { c, hot } = fakeHot({ bnb: '0.5', usdt: '12' });
  c.bal.USDT.set(TREASURY, toUnits('3'));
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { config: { ...config, hotWalletAlertBnb: '0.1' }, actorId: admin.id });

  let w = await recordWallets(t.ctx, hot);
  assert.equal(w.hot.address, HOT);
  assert.equal(w.hot.usdt, '12');
  assert.equal(w.treasury.address, TREASURY);
  assert.equal(w.treasury.usdt, '3');
  assert.equal(w.lowBnb, false);

  c.bal.BNB.set(HOT, toUnits('0.05'));
  w = await recordWallets(t.ctx, hot);
  assert.equal(w.lowBnb, true);
  await recordWallets(t.ctx, hot);
  assert.equal(t.sent.filter((x) => /low on BNB/.test(x.subject)).length, 1, 'emailed once, not on every check');
  assert.equal((await walletsStatus(t.db)).lowBnb, true);

  c.bal.BNB.set(HOT, toUnits('1'));
  await recordWallets(t.ctx, hot);
  c.bal.BNB.set(HOT, toUnits('0.01'));
  await recordWallets(t.ctx, hot);
  assert.equal(t.sent.filter((x) => /low on BNB/.test(x.subject)).length, 2, 'topped up, then low again: a new alert');
});

test('the wallet API needs a staff sign-in', async () => {
  const res = await t.app.inject({ method: 'GET', url: '/api/admin/wallet' });
  assert.equal(res.statusCode, 401);
});

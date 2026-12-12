import { test, before, after, beforeEach } from 'node:test';
import { sendOutbox } from '../src/services/notify.js';
import assert from 'node:assert/strict';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { requestWithdrawal, approveWithdrawals } from '../src/services/withdrawals.js';
import { processNextPayout } from '../src/services/payouts.js';
import { toUnits } from '../src/lib/money.js';
import { post } from '../src/services/ledger.js';
import { buyMembership } from '../src/services/purchase.js';
import { withTx } from '../src/db.js';

let t;
const EXTERNAL = Wallet.createRandom().address;

async function settings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}

/** In-memory chain: records broadcasts, lets tests decide receipts and nonces. */
function fakeChain({ usdt = '1000', bnb = '1' } = {}) {
  const chain = {
    address: Wallet.createRandom().address,
    usdt: toUnits(usdt), bnb: toUnits(bnb), head: 100,
    latestNonce: 0, pendingNonce: 0,
    signed: [], broadcasts: [], receipts: new Map(), failBroadcast: null,
    receiptAppearsOnSecondLook: null,
    async getUsdtBalance() { return this.usdt; },
    async getNativeBalance() { return this.bnb; },
    async getBlockNumber() { return this.head; },
    async getNonce(tag) { return tag === 'latest' ? this.latestNonce : this.pendingNonce; },
    async signTransfer({ to, amount, nonce }) {
      const raw = `0xraw-${this.address}-${to}-${amount}-${nonce}`;
      const hash = keccak256(toUtf8Bytes(raw));
      this.signed.push({ to, amount, nonce, raw, hash });
      return { raw, hash };
    },
    async broadcast(raw) {
      if (this.failBroadcast) throw new Error(this.failBroadcast);
      this.broadcasts.push(raw);
      this.pendingNonce = Math.max(this.pendingNonce, this.signed.find((s) => s.raw === raw).nonce + 1);
    },
    async getReceipt(hash) {
      if (this.receiptAppearsOnSecondLook === hash) {
        this.receiptAppearsOnSecondLook = null; // first look: nothing yet
        this.receipts.set(hash, { status: 1, blockNumber: this.head });
        return null;
      }
      return this.receipts.get(hash) ?? null;
    },
    mine(hash, status = 1) {
      const s = this.signed.find((x) => x.hash === hash);
      this.receipts.set(hash, { status, blockNumber: this.head });
      this.latestNonce = Math.max(this.latestNonce, s.nonce + 1);
      if (status === 1) this.usdt -= s.amount;
    },
  };
  return chain;
}

let adminUser;
before(async () => {
  t = await setup();
  const id = await makeUser(t, { email: 'ops@x.com', username: 'ops' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE id = ?", [id]);
  [[adminUser]] = await t.db.query('SELECT * FROM users WHERE id = ?', [id]);
});
after(async () => { await t.close(); });
beforeEach(async () => {
  await t.db.query("UPDATE withdrawals SET status = 'cancelled' WHERE status IN ('pending_review','approved','sending')");
  await settings({ withdrawalsEnabled: true, minWithdrawal: '10', withdrawalFee: '1', dailyWithdrawalLimit: '1000', autoApproveBelow: '0', freeTierWithdrawals: true });
});

let n = 0;
const newUser = (bal = '100') => makeUser(t, { email: `w${++n}@x.com`, username: `w_user${n}`, balance: bal });
const statusOf = async (id) => (await t.db.query('SELECT status FROM withdrawals WHERE id = ?', [id]))[0][0].status;

test('requesting holds the amount immediately; fee is kept, net is what gets sent', async () => {
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '40' });
  assert.equal(w.status, 'pending_review');
  assert.equal(w.netAmount, '39.000000000000000000');
  assert.equal(await balance(t, u), '60.000000000000000000');
});

test('rules: paused, minimum, balance, bad addresses, daily limit', async () => {
  const u = await newUser('2000');
  const req = (amount, toAddress = EXTERNAL) => requestWithdrawal(t.ctx, { userId: u, toAddress, amount });

  await settings({ withdrawalsEnabled: false });
  await assert.rejects(req('20'), /paused/);
  await settings({ withdrawalsEnabled: true });

  await assert.rejects(req('9.99'), /minimum/);
  await assert.rejects(req('20', 'not-an-address'), /valid/);
  await assert.rejects(req('20', '0x0000000000000000000000000000000000000000'), /valid/);
  await assert.rejects(req('20', t.cfg.chain.usdtAddress), /token contract/);
  const [[own]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [u]);
  await assert.rejects(req('20', own.deposit_address), /deposit address/);

  await req('600');
  await assert.rejects(req('401'), /daily withdrawal limit/);
  await req('400');

  const poor = await newUser('15');
  await assert.rejects(requestWithdrawal(t.ctx, { userId: poor, toAddress: EXTERNAL, amount: '20' }), (e) => e.statusCode === 402);
  assert.equal(await balance(t, poor), '15.000000000000000000');
});

test('concurrent requests cannot overdraw', async () => {
  const u = await newUser('50');
  const r = await Promise.allSettled([1, 2, 3].map(() => requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' })));
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(await balance(t, u), '20.000000000000000000');
});

test('member can cancel while pending; admin rejection refunds and emails the reason', async () => {
  const u = await newUser('100');
  const a = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  const { cookie } = await login(t, `w${n}@x.com`);
  const c = await t.app.inject({ method: 'POST', url: `/api/me/withdrawals/${a.id}/cancel`, headers: { cookie } });
  assert.equal(c.statusCode, 200, c.body);
  assert.equal(await balance(t, u), '100.000000000000000000');

  const b = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  const { cookie: adminCookie } = await staffLogin(t, 'ops@x.com');
  const r = await t.app.inject({ method: 'POST', url: `/api/admin/withdrawals/${b.id}/reject`, headers: { cookie: adminCookie }, payload: { reason: 'Please verify your account' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await balance(t, u), '100.000000000000000000');
  await sendOutbox(t.ctx); // notices are emailed from the outbox
  assert.ok(t.sent.some((m) => m.to === `w${n}@x.com` && /Please verify your account/.test(m.text)));

  // A rejected one can't be cancelled or rejected again
  const again = await t.app.inject({ method: 'POST', url: `/api/admin/withdrawals/${b.id}/reject`, headers: { cookie: adminCookie }, payload: { reason: 'x' } });
  assert.equal(again.statusCode, 400);
  assert.equal(await balance(t, u), '100.000000000000000000');
});

test('admins approve; members cannot approve', async () => {
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '20' });
  const { cookie } = await login(t, `w${n}@x.com`);
  const r = await t.app.inject({ method: 'POST', url: '/api/admin/withdrawals/approve', headers: { cookie }, payload: { ids: [w.id] } });
  assert.equal(r.statusCode, 403);

  const ok = await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  assert.equal(ok.approved, 1);
  assert.equal(await statusOf(w.id), 'approved');
});

test('auto-approve applies only at or below the threshold', async () => {
  await settings({ autoApproveBelow: '50' });
  const u = await newUser('200');
  assert.equal((await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '50' })).status, 'approved');
  assert.equal((await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '50.01' })).status, 'pending_review');
});

test('free tier switch off: a member who never bought a membership withdraws only what they deposited', async () => {
  const u = await makeUser(t, { email: 'farmer@x.com', username: 'farmer' });
  const credit = (amount, kind) => withTx(t.db, (conn) => post(conn, { userId: u, amount: toUnits(amount), kind }));
  await credit('30', 'deposit');
  await credit('70', 'commission'); // earned from a team: not theirs to cash out on the free tier
  const req = (amount) => requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount });

  // On (the default): the whole balance, as before.
  const w = await req('80');
  assert.equal(w.status, 'pending_review');
  await t.db.query("UPDATE withdrawals SET status = 'cancelled' WHERE id = ?", [w.id]);
  await withTx(t.db, (conn) => post(conn, { userId: u, amount: toUnits('80'), kind: 'withdrawal_reversal' }));

  await settings({ freeTierWithdrawals: false });
  // That withdrawal came back, so 30 of their own is still withdrawable; commission is not.
  await assert.rejects(req('31'), /only USDT you deposited yourself: up to 30 USDT/);
  await req('20');
  await assert.rejects(req('11'), /up to 10 USDT/);
  await req('10');
  await assert.rejects(req('10'), /only USDT you deposited yourself\. Commission/);
  assert.equal(await balance(t, u), '70.000000000000000000');

  // Once they buy a membership, no limit.
  await credit('30', 'deposit');
  await buyMembership(t.db, { userId: u });
  await req('20');

  // A membership that ran out is the free tier again, until they renew.
  await t.db.query("UPDATE users SET membership_expires_at = UTC_TIMESTAMP() - INTERVAL 1 DAY WHERE id = ?", [u]);
  await assert.rejects(req('10'), /Until you have an active membership you can withdraw only USDT you deposited yourself/);
  await buyMembership(t.db, { userId: u });
  await req('10');
  await settings({ freeTierWithdrawals: true });
});

test('payout: signs, saves before broadcasting, confirms, and emails the user', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '25' });
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'idle', 'pending_review is never paid');

  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  const r = await processNextPayout(t.ctx, chain);
  assert.equal(r.action, 'broadcast');
  assert.equal(chain.signed.length, 1);
  assert.equal(chain.signed[0].to, EXTERNAL);
  assert.equal(chain.signed[0].amount, toUnits('24'), 'net of the 1 USDT fee');
  assert.equal(await statusOf(w.id), 'sending');

  assert.equal((await processNextPayout(t.ctx, chain)).action, 'waiting');
  chain.mine(chain.signed[0].hash);
  assert.equal((await processNextPayout(t.ctx, chain, { confirmations: 3 })).action, 'confirming');
  chain.head += 2;
  assert.equal((await processNextPayout(t.ctx, chain, { confirmations: 3 })).action, 'sent');
  assert.equal(await statusOf(w.id), 'sent');
  assert.equal(chain.signed.length, 1, 'signed exactly once');
  await sendOutbox(t.ctx); // notices are emailed from the outbox
  assert.ok(t.sent.some((m) => /withdrawal was sent/.test(m.subject) && m.text.includes(chain.signed[0].hash) && /<html/.test(m.html)));
  assert.equal(await balance(t, u), '75.000000000000000000');
});

test('crash after saving but before broadcasting: the same signed tx is re-sent, never a new one', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });

  chain.failBroadcast = 'connection reset';
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'broadcast_error');
  assert.equal(await statusOf(w.id), 'sending');

  chain.failBroadcast = null;
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'waiting');
  assert.equal(chain.signed.length, 1, 'no second signature');
  assert.deepEqual(chain.broadcasts, [chain.signed[0].raw]);
  chain.mine(chain.signed[0].hash); chain.head += 5;
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'sent');
});

test('one at a time: the next withdrawal waits until the in-flight one is settled', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const a = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '20' });
  const b = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '20' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [a.id, b.id] });
  await processNextPayout(t.ctx, chain);
  await processNextPayout(t.ctx, chain);
  assert.equal(chain.signed.length, 1);
  chain.mine(chain.signed[0].hash); chain.head += 5;
  await processNextPayout(t.ctx, chain);
  await processNextPayout(t.ctx, chain);
  assert.equal(chain.signed.length, 2);
  assert.equal(chain.signed[1].nonce, 1);
});

test('reverted on chain: refunded in full', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  await processNextPayout(t.ctx, chain);
  chain.mine(chain.signed[0].hash, 0);
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'failed');
  assert.equal(await statusOf(w.id), 'failed');
  assert.equal(await balance(t, u), '100.000000000000000000');
});

test('dropped tx (nonce used by something else): refunded, but never if ours was mined meanwhile', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  await processNextPayout(t.ctx, chain);

  // Race: our tx lands between the first receipt check and the nonce check.
  chain.latestNonce = 1;
  chain.receiptAppearsOnSecondLook = chain.signed[0].hash;
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'recheck');
  assert.equal(await statusOf(w.id), 'sending');
  assert.equal(await balance(t, u), '70.000000000000000000', 'not refunded');
  chain.head += 5;
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'sent');

  // Genuinely dropped:
  const w2 = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w2.id] });
  await processNextPayout(t.ctx, chain);
  chain.latestNonce = 5;
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'dropped');
  assert.equal(await statusOf(w2.id), 'failed');
  assert.equal(await balance(t, u), '70.000000000000000000');
});

test('payout wallet short of USDT or gas: waits and reports, sends nothing', async () => {
  const chain = fakeChain({ usdt: '10' });
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  const r = await processNextPayout(t.ctx, chain);
  assert.equal(r.action, 'insufficient');
  assert.match(r.message, /more USDT/);
  chain.usdt = toUnits('100'); chain.bnb = 0n;
  assert.match((await processNextPayout(t.ctx, chain)).message, /BNB for gas/);
  assert.equal(chain.signed.length, 0);

  const { cookie } = await staffLogin(t, 'ops@x.com');
  const s = (await t.app.inject({ method: 'GET', url: '/api/admin/payout', headers: { cookie } })).json();
  assert.match(s.wallet.message, /BNB for gas/);
  assert.equal(s.queue.approved_count, 1);
});

test('an approved withdrawal rejected before signing is never sent', async () => {
  const chain = fakeChain();
  const u = await newUser('100');
  const w = await requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount: '30' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  const { cookie } = await staffLogin(t, 'ops@x.com');
  await t.app.inject({ method: 'POST', url: `/api/admin/withdrawals/${w.id}/reject`, headers: { cookie }, payload: { reason: 'fraud check' } });
  assert.equal((await processNextPayout(t.ctx, chain)).action, 'idle');
  assert.equal(chain.signed.length, 0);
});

test('ledger still matches balances after all of the above', async () => {
  const [rows] = await t.db.query(
    `SELECT b.user_id FROM balances b LEFT JOIN (SELECT user_id, SUM(amount) s FROM ledger_entries GROUP BY user_id) l
       ON l.user_id = b.user_id WHERE b.available <> COALESCE(l.s, 0)`,
  );
  assert.deepEqual(rows, []);
});

test('settings refuse a fee that would swallow the minimum withdrawal', async () => {
  const { config } = await currentSettings(t.db);
  await assert.rejects(saveSettings(t.db, { actorId: null, config: { ...config, minWithdrawal: '5', withdrawalFee: '5' } }), /smaller than minWithdrawal/);
});

test('ALLI withdrawals: from ALLI held in ALLI APP, reviewed, paid in the ALLI token; refunded to the ALLI balance', async () => {
  const u = await makeUser(t, { email: 'alli.w@x.com', username: 'alliw' });
  await t.db.query('UPDATE users SET alli_balance = 5000 WHERE id = ?', [u]);
  const req = (amount, extra = {}) => requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount, currency: 'ALLI', ...extra });
  const alliOf = async () => (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [u]))[0][0].alli_balance;

  await assert.rejects(req('2000'), /ALLI withdrawals are paused/); // off by default
  await settings({ alliWithdrawalsEnabled: true, minAlliWithdrawal: '1000', alliWithdrawalFee: '10', dailyAlliWithdrawalLimit: '0', autoApproveBelow: '1000000' });
  await assert.rejects(req('999'), /minimum withdrawal is 1000 ALLI/);
  await assert.rejects(req('2000', { toAddress: t.cfg.chain.usdtAddress }), /token contract/);
  await assert.rejects(req('6000'), (e) => e.statusCode === 402);

  const w = await req('2000');
  assert.equal(w.currency, 'ALLI');
  assert.equal(w.status, 'pending_review', 'ALLI always waits for review, whatever the USDT auto-approve says');
  assert.equal(w.netAmount, '1990.000000000000000000');
  assert.equal(await alliOf(), '3000.000000000000000000');
  assert.equal(await balance(t, u), '0.000000000000000000', 'the USDT balance is not touched');
  const [[entry]] = await t.db.query("SELECT kind, amount, balance_after, withdrawal_id FROM alli_entries WHERE user_id = ? AND kind = 'withdrawal'", [u]);
  assert.equal(Number(entry.withdrawal_id), w.id);

  // Listed apart from USDT withdrawals.
  const { listUserWithdrawals } = await import('../src/services/withdrawals.js');
  assert.deepEqual((await listUserWithdrawals(t.db, u, 'ALLI')).map((x) => x.id), [w.id]);
  assert.deepEqual(await listUserWithdrawals(t.db, u), []);

  // Rejected: the ALLI comes back.
  const second = await req('1000');
  const admin = { id: adminUser.id };
  const { rejectWithdrawal } = await import('../src/services/withdrawals.js');
  await rejectWithdrawal(t.ctx, admin, { id: second.id, reason: 'test' });
  assert.equal(await alliOf(), '3000.000000000000000000');

  // Approved and paid: the worker signs an ALLI token transfer, after checking the hot wallet's ALLI.
  await approveWithdrawals(t.ctx, admin, { ids: [w.id] });
  const chain = fakeChain({ usdt: '0' });
  const ALLI_TOKEN = '0x00000000000000000000000000000000000a11e1';
  chain.alliAddress = ALLI_TOKEN;
  let alliHeld = toUnits('100');
  chain.getAlliBalance = async () => alliHeld;
  const sign = chain.signTransfer.bind(chain);
  const tokens = [];
  chain.signTransfer = async (args) => { tokens.push(args.token); return sign(args); };
  const short = await processNextPayout(t.ctx, chain, { confirmations: 1 });
  assert.equal(short.action, 'insufficient');
  assert.match(short.message, /needs more ALLI/);
  alliHeld = toUnits('5000');
  const sent = await processNextPayout(t.ctx, chain, { confirmations: 1 });
  assert.equal(sent.action, 'broadcast');
  assert.deepEqual(tokens, [ALLI_TOKEN]);
  chain.mine(sent.hash);
  assert.equal((await processNextPayout(t.ctx, chain, { confirmations: 1 })).action, 'sent');
  await sendOutbox(t.ctx);
  assert.ok(t.sent.some((m) => m.to === 'alli.w@x.com' && /1990 ALLI was sent/.test(m.text ?? m.html ?? '')));

  // The free-tier rule: a member who never bought a membership cannot withdraw ALLI while it is off.
  await settings({ freeTierWithdrawals: false });
  await assert.rejects(req('1000'), /withdraw only ALLI you deposited yourself\. ALLI from stars/);

  // ALLI they deposited themselves is theirs to withdraw, up to what they deposited, less what they withdrew. ALLI from
  // stars stays.
  const d = await makeUser(t, { email: 'alli.d@x.com', username: 'allid' });
  await t.db.query('UPDATE users SET alli_balance = 4000 WHERE id = ?', [d]); // from stars
  const reqD = (amount) => requestWithdrawal(t.ctx, { userId: d, toAddress: EXTERNAL, amount, currency: 'ALLI' });
  const { creditAlliDeposit } = await import('../src/services/deposits.js');
  assert.equal(await creditAlliDeposit(t.db, { userId: d, txHash: `0x${'5'.repeat(64)}`, logIndex: 0, blockNumber: 1, from: EXTERNAL, amount: toUnits('2500') }), true);
  assert.equal(await creditAlliDeposit(t.db, { userId: d, txHash: `0x${'5'.repeat(64)}`, logIndex: 0, blockNumber: 1, from: EXTERNAL, amount: toUnits('2500') }), false);
  assert.equal((await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [d]))[0][0].alli_balance, '6500.000000000000000000');
  await assert.rejects(reqD('2600'), /up to 2500 ALLI now/);
  assert.equal((await reqD('1200')).status, 'pending_review');
  await assert.rejects(reqD('1400'), /up to 1300 ALLI now/);
  await settings({ freeTierWithdrawals: true, alliWithdrawalsEnabled: false, autoApproveBelow: '0' });
});

test('ALLI auto-withdraw: on, a withdrawal that passes the checks skips review; off, it waits; USDT keeps its own rule', async () => {
  const u = await makeUser(t, { email: 'alli.auto@x.com', username: 'alliauto', activeDays: 30, balance: '500' });
  await t.db.query('UPDATE users SET alli_balance = 10000 WHERE id = ?', [u]);
  const req = (amount, currency = 'ALLI') => requestWithdrawal(t.ctx, { userId: u, toAddress: EXTERNAL, amount, currency });
  await settings({ withdrawalsEnabled: true, alliWithdrawalsEnabled: true, minAlliWithdrawal: '1000', alliWithdrawalFee: '0', dailyAlliWithdrawalLimit: '5000', autoApproveBelow: '0', freeTierWithdrawals: true, alliAutoWithdraw: false });
  assert.equal((await req('1000')).status, 'pending_review', 'off by default: staff review it');

  await settings({ alliAutoWithdraw: true });
  assert.equal((await currentSettings(t.db)).config.alliAutoWithdraw, true);
  assert.equal((await req('3000')).status, 'approved', 'on: straight to the payout queue');
  await assert.rejects(req('2000'), /daily withdrawal limit of 5000 ALLI/, 'the checks still apply');
  assert.equal((await req('20', 'USDT')).status, 'pending_review', 'USDT withdrawals keep autoApproveBelow');
  await settings({ alliAutoWithdraw: false });
});

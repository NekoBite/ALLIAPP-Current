import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { sendTransfer, listTransfers, lookupTransferRecipient } from '../src/services/transfers.js';
import { buyMembership } from '../src/services/purchase.js';
import { toUnits } from '../src/lib/money.js';
import { withTx } from '../src/db.js';

let t;

async function settings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}

let n = 0;
const newUser = (bal = '100') => makeUser(t, { email: `t${++n}@x.com`, username: `t_user${n}`, balance: bal });

/** Sets a member's in-app ALLI balance and writes the matching history row (as a swap would). */
async function giveAlli(userId, amount, kind = 'swap') {
  await withTx(t.db, async (conn) => {
    await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [amount, userId]);
    await conn.query('INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, ?, ?, ?)', [userId, kind, amount, amount]);
  });
}

const alliOf = async (id) => (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance;
const addressOf = async (id) => (await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]))[0][0].deposit_address;
const usernameOf = async (id) => (await t.db.query('SELECT username FROM users WHERE id = ?', [id]))[0][0].username;

/** The books: every member's balance must equal the sum of their ledger rows. */
async function assertLedgerMatchesBalances() {
  const [rows] = await t.db.query(
    `SELECT u.id, b.available, COALESCE(SUM(le.amount), 0) AS ledger
       FROM users u JOIN balances b ON b.user_id = u.id LEFT JOIN ledger_entries le ON le.user_id = u.id
      GROUP BY u.id, b.available HAVING ledger <> b.available`,
  );
  assert.deepEqual(rows, [], 'balances must equal the ledger sum');
}

before(async () => {
  t = await setup();
});
after(async () => { await t.close(); });

beforeEach(async () => {
  await settings({
    transfersEnabled: true,
    minTransferUsdt: '1',
    dailyTransferUsdt: '1000',
    minTransferAlli: '1',
    dailyTransferAlli: '1000000',
    freeTierWithdrawals: true,
  });
});

test('a USDT transfer moves the money and writes both ledger rows', async () => {
  const from = await newUser('100');
  const to = await newUser('0');

  const transfer = await sendTransfer(t.ctx, {
    userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '25',
  });

  assert.equal(transfer.amount, '25.000000000000000000');
  assert.equal(transfer.toUsername, await usernameOf(to));
  assert.equal(transfer.direction, 'out');
  assert.equal(await balance(t, from), '75.000000000000000000');
  assert.equal(await balance(t, to), '25.000000000000000000');

  const [rows] = await t.db.query(
    "SELECT user_id, amount, kind FROM ledger_entries WHERE kind IN ('transfer_in','transfer_out') AND user_id IN (?, ?) ORDER BY id", [from, to]);
  assert.deepEqual(rows.map((r) => [r.user_id, r.amount, r.kind]), [
    [from, '-25.000000000000000000', 'transfer_out'],
    [to, '25.000000000000000000', 'transfer_in'],
  ]);

  const [transfers] = await t.db.query('SELECT * FROM transfers WHERE from_user_id = ? AND to_user_id = ?', [from, to]);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].from_user_id, from);
  assert.equal(transfers[0].to_user_id, to);

  const [notes] = await t.db.query("SELECT user_id, kind FROM notifications WHERE kind = 'transfer_in'");
  assert.deepEqual(notes.map((x) => x.user_id), [to], 'the recipient is told about the money');
  await assertLedgerMatchesBalances();
});

test('a transfer can name the recipient by their deposit address', async () => {
  const from = await newUser('50');
  const to = await newUser('0');
  await sendTransfer(t.ctx, { userId: from, to: await addressOf(to), currency: 'USDT', amount: '10' });
  assert.equal(await balance(t, to), '10.000000000000000000');
});

test('a transfer can name the recipient by a bare username', async () => {
  const from = await newUser('50');
  const to = await newUser('0');
  await sendTransfer(t.ctx, { userId: from, to: await usernameOf(to), currency: 'USDT', amount: '10' });
  assert.equal(await balance(t, to), '10.000000000000000000');
});

test('you cannot transfer to yourself, by username or by your own deposit address', async () => {
  const me = await newUser('50');
  for (const to of [`@${await usernameOf(me)}`, await addressOf(me)]) {
    await assert.rejects(
      sendTransfer(t.ctx, { userId: me, to, currency: 'USDT', amount: '5' }),
      (err) => err.statusCode === 400 && /yourself/i.test(err.message),
    );
  }
  assert.equal(await balance(t, me), '50.000000000000000000');
});

test('unknown recipients, bad currencies and amounts below the minimum are refused', async () => {
  const me = await newUser('50');
  const send = (patch) => sendTransfer(t.ctx, { userId: me, currency: 'USDT', amount: '5', to: '@nobody', ...patch });
  await assert.rejects(send({ to: '@nobody' }), (e) => e.statusCode === 400 && /member/i.test(e.message));
  await assert.rejects(send({ to: '@nobody', currency: 'BNB' }), (e) => e.statusCode === 400);
  await assert.rejects(send({ to: '@nobody', amount: '0.5' }), (e) => e.statusCode === 400 && /minimum/i.test(e.message));
  await assert.rejects(send({ to: '@nobody', amount: '0' }), (e) => e.statusCode === 400);
  await assert.rejects(send({ to: '@nobody', amount: 'five' }), (e) => e.statusCode === 400);
});

test('transfers are refused while the switch is off', async () => {
  await settings({ transfersEnabled: false });
  const from = await newUser('50');
  const to = await newUser('0');
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '5' }),
    (e) => e.statusCode === 400 && /paused/i.test(e.message),
  );
});

test('insufficient balance changes nothing at all', async () => {
  const from = await newUser('20');
  const to = await newUser('0');
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '25' }),
    (e) => e.statusCode === 402,
  );
  assert.equal(await balance(t, from), '20.000000000000000000');
  assert.equal(await balance(t, to), '0.000000000000000000');
  assert.equal((await t.db.query('SELECT * FROM transfers WHERE from_user_id = ? OR to_user_id = ?', [from, to]))[0].length, 0);
  assert.equal((await t.db.query("SELECT * FROM ledger_entries WHERE kind LIKE 'transfer_%' AND user_id IN (?, ?)", [from, to]))[0].length, 0);
});

test('a suspended member cannot receive', async () => {
  const from = await newUser('50');
  const to = await newUser('0');
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE id = ?', [to]);
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '5' }),
    (e) => e.statusCode === 400 && /suspended/i.test(e.message),
  );
});

test('an ALLI transfer moves the in-app ALLI balance and writes both history rows', async () => {
  const from = await newUser('0');
  const to = await newUser('0');
  await giveAlli(from, '5000');
  await giveAlli(to, '100');

  const transfer = await sendTransfer(t.ctx, {
    userId: from, to: `@${await usernameOf(to)}`, currency: 'ALLI', amount: '1200',
  });

  assert.equal(transfer.currency, 'ALLI');
  assert.equal(await alliOf(from), '3800.000000000000000000');
  assert.equal(await alliOf(to), '1300.000000000000000000');

  const [rows] = await t.db.query("SELECT user_id, amount, kind FROM alli_entries WHERE kind IN ('transfer_in','transfer_out') ORDER BY id");
  assert.deepEqual(rows.map((r) => [r.user_id, r.amount, r.kind]), [
    [from, '1200.000000000000000000', 'transfer_out'],
    [to, '1200.000000000000000000', 'transfer_in'],
  ]);
  // USDT books are untouched by an ALLI transfer.
  assert.equal(await balance(t, from), '0.000000000000000000');
});

test('an ALLI transfer cannot go below zero', async () => {
  const from = await newUser('0');
  const to = await newUser('0');
  await giveAlli(from, '100');
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'ALLI', amount: '101' }),
    (e) => e.statusCode === 402,
  );
  assert.equal(await alliOf(from), '100.000000000000000000');
});

test('free tier: until a membership is bought, only deposited USDT can be transferred', async () => {
  await settings({ freeTierWithdrawals: false });
  // `balance` arrives as a staff adjustment, not a deposit: none of it is the member's own money.
  const from = await newUser('100');
  const to = await newUser('0');
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '10' }),
    (e) => e.statusCode === 400 && /membership/i.test(e.message),
  );
  await buyMembership(t.db, { userId: from });
  await sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '10' });
  assert.equal(await balance(t, to), '10.000000000000000000');
});

test('free tier: ALLI from stars cannot be transferred before a membership', async () => {
  await settings({ freeTierWithdrawals: false });
  const from = await newUser('0');
  const to = await newUser('0');
  await giveAlli(from, '5000', 'swap');
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: `@${await usernameOf(to)}`, currency: 'ALLI', amount: '100' }),
    (e) => e.statusCode === 400 && /membership/i.test(e.message),
  );
});

test('the same idempotency key moves money once and returns the first answer', async () => {
  const from = await newUser('100');
  const to = await newUser('0');
  const toName = `@${await usernameOf(to)}`;
  const send = () => sendTransfer(t.ctx, {
    userId: from, to: toName, currency: 'USDT', amount: '10', idempotencyKey: 'k1',
  });
  const first = await send();
  const second = await send();
  assert.equal(second.duplicate, true);
  assert.equal(second.id, first.id);
  assert.equal(await balance(t, from), '90.000000000000000000');
  assert.equal(await balance(t, to), '10.000000000000000000');
  assert.equal((await t.db.query('SELECT * FROM transfers WHERE from_user_id = ?', [from]))[0].length, 1);
});

test('the daily transfer limit stops the second transfer', async () => {
  await settings({ dailyTransferUsdt: '50' });
  const from = await newUser('100');
  const to = await newUser('0');
  const toName = `@${await usernameOf(to)}`;
  await sendTransfer(t.ctx, { userId: from, to: toName, currency: 'USDT', amount: '30' });
  await assert.rejects(
    sendTransfer(t.ctx, { userId: from, to: toName, currency: 'USDT', amount: '30' }),
    (e) => e.statusCode === 400 && /daily/i.test(e.message),
  );
  assert.equal(await balance(t, to), '30.000000000000000000');
});

test('concurrent transfers never overdraw and never break the ledger', async () => {
  const from = await newUser('100');
  const to = await newUser('0');
  const toName = `@${await usernameOf(to)}`;
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => sendTransfer(t.ctx, { userId: from, to: toName, currency: 'USDT', amount: '30' })),
  );
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(ok, 3);
  assert.equal(await balance(t, from), '10.000000000000000000');
  assert.equal(await balance(t, to), '90.000000000000000000');
  for (const r of results.filter((x) => x.status === 'rejected')) assert.equal(r.reason.statusCode, 402);
  await assertLedgerMatchesBalances();
});

test('history shows transfers in both directions, newest first, with the other member', async () => {
  const a = await newUser('100');
  const b = await newUser('0');
  await sendTransfer(t.ctx, { userId: a, to: `@${await usernameOf(b)}`, currency: 'USDT', amount: '10', note: 'thanks' });
  await sendTransfer(t.ctx, { userId: b, to: `@${await usernameOf(a)}`, currency: 'USDT', amount: '4' });

  const ofA = await listTransfers(t.db, a, 'USDT');
  assert.equal(ofA.length, 2);
  assert.deepEqual(ofA.map((x) => [x.direction, x.counterpart, x.note]), [
    ['in', await usernameOf(b), null],
    ['out', await usernameOf(b), 'thanks'],
  ]);
  const ofB = await listTransfers(t.db, b, 'USDT');
  assert.deepEqual(ofB.map((x) => x.direction), ['out', 'in']);
});

test('HTTP: POST /api/me/transfers sends the money for a signed-in member', async () => {
  const from = await newUser('100');
  const fromEmail = (await t.db.query('SELECT email FROM users WHERE id = ?', [from]))[0][0].email;
  const to = await newUser('0');
  const { cookie } = await login(t, fromEmail);
  const res = await t.app.inject({
    method: 'POST', url: '/api/me/transfers', headers: { cookie, 'idempotency-key': 'route-1' },
    payload: { to: `@${await usernameOf(to)}`, currency: 'USDT', amount: '12' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().toUsername, await usernameOf(to));
  assert.equal(await balance(t, to), '12.000000000000000000');

  const list = await t.app.inject({ method: 'GET', url: '/api/me/transfers?currency=USDT', headers: { cookie } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 1);
  assert.equal(list.json()[0].direction, 'out');
  assert.equal(await balance(t, from), '88.000000000000000000');
});

test('lookup: another member, a stranger, your own address, a suspended member, garbage', async () => {
  const me = await newUser('0');
  const other = await newUser('0');
  const gone = await newUser('0');
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE id = ?', [gone]);
  const lookup = (address) => lookupTransferRecipient(t.db, { userId: me, address });

  let r = await lookup(await addressOf(other));
  assert.deepEqual([r.member, r.self, r.suspended, r.username], [true, false, false, await usernameOf(other)]);

  r = await lookup('0x' + '11'.repeat(20));
  assert.deepEqual([r.member, r.self, r.username], [false, false, null]);

  r = await lookup(await addressOf(me));
  assert.equal(r.self, true);

  r = await lookup(await addressOf(gone));
  assert.deepEqual([r.member, r.suspended], [true, true]);

  await assert.rejects(lookup('not-an-address'), (e) => e.statusCode === 400);
});

test('HTTP: GET /api/me/transfers/lookup answers whether an address is a member', async () => {
  const me = await newUser('0');
  const other = await newUser('0');
  const meEmail = (await t.db.query('SELECT email FROM users WHERE id = ?', [me]))[0][0].email;
  const { cookie } = await login(t, meEmail);
  const res = await t.app.inject({
    method: 'GET', url: `/api/me/transfers/lookup?address=${await addressOf(other)}`, headers: { cookie },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { member: true, self: false, suspended: false, username: await usernameOf(other) });
});

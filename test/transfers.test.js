import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { requestWithdrawal } from '../src/services/withdrawals.js';
import { alliHistory } from '../src/services/swap.js';
import { buyMembership } from '../src/services/purchase.js';
import { toUnits } from '../src/lib/money.js';
import { post } from '../src/services/ledger.js';
import { withTx } from '../src/db.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

async function settings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}
const addrOf = async (id) => (await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]))[0][0].deposit_address;
const alliOf = async (id) => (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance;
const giveAlli = (id, amount) => t.db.query('UPDATE users SET alli_balance = ? WHERE id = ?', [amount, id]);
const send = async (from, to, amount, currency = 'USDT', idempotencyKey = null) =>
  requestWithdrawal(t.ctx, { userId: from, toAddress: await addrOf(to), amount, currency, idempotencyKey });
const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
const ledgerMatches = async () => (await t.db.query(
  `SELECT b.user_id FROM balances b LEFT JOIN (SELECT user_id, SUM(amount) s FROM ledger_entries GROUP BY user_id) l
     ON l.user_id = b.user_id WHERE b.available <> COALESCE(l.s, 0)`))[0];

test('off by default: another member\'s deposit address is refused, as before', async () => {
  const a = await makeUser(t, { email: 'off-a@x.com', username: 'offa', balance: '50' });
  const b = await makeUser(t, { email: 'off-b@x.com', username: 'offb' });
  await assert.rejects(() => send(a, b, '10'), /deposit address/);
  assert.equal(await balance(t, a), '50.000000000000000000');
});

test('USDT: sent to a member\'s deposit address arrives at once, inside ALLI Run, with nothing on chain', async () => {
  await settings({ transfersEnabled: true });
  const a = await makeUser(t, { email: 'u-a@x.com', username: 'usera', balance: '50' });
  const b = await makeUser(t, { email: 'u-b@x.com', username: 'userb' });
  const r = await send(a, b, '12.5');
  assert.equal(r.status, 'sent');
  assert.equal(r.transfer, true);
  assert.equal(r.recipient, 'userb');
  assert.equal(r.fee, '0');
  assert.equal(r.txHash, null);
  assert.equal(await balance(t, a), '37.500000000000000000');
  assert.equal(await balance(t, b), '12.500000000000000000');

  const [[row]] = await t.db.query('SELECT * FROM transfers WHERE id = ?', [r.id]);
  assert.deepEqual([Number(row.from_user_id), Number(row.to_user_id), row.currency, Number(row.amount)], [a, b, 'USDT', 12.5]);
  const [entries] = await t.db.query("SELECT user_id, kind, amount, ref_type, ref_id FROM ledger_entries WHERE ref_type = 'transfer' AND ref_id = ? ORDER BY id", [r.id]);
  assert.deepEqual(entries.map((e) => [Number(e.user_id), e.kind, Number(e.amount)]), [[a, 'transfer_out', -12.5], [b, 'transfer_in', 12.5]]);
  const [[none]] = await t.db.query('SELECT COUNT(*) AS n FROM withdrawals WHERE user_id = ?', [a]);
  assert.equal(Number(none.n), 0, 'it is not a withdrawal: nothing to review, send or sweep');
  const [notes] = await t.db.query('SELECT title, body FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1', [b]);
  assert.match(notes[0].title, /You received 12.5 USDT/);
  assert.match(notes[0].body, /@usera/);
  assert.deepEqual(await ledgerMatches(), []);
});

test('USDT: not enough balance changes nothing; two simultaneous sends of the whole balance get one through', async () => {
  const a = await makeUser(t, { email: 'race-a@x.com', username: 'racea', balance: '20' });
  const b = await makeUser(t, { email: 'race-b@x.com', username: 'raceb' });
  await assert.rejects(() => send(a, b, '25'), /Insufficient balance/);
  assert.equal(await balance(t, a), '20.000000000000000000');
  const results = await Promise.allSettled([send(a, b, '20'), send(a, b, '20'), send(a, b, '20')]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(await balance(t, a), '0.000000000000000000');
  assert.equal(await balance(t, b), '20.000000000000000000');
  const [[n]] = await t.db.query('SELECT COUNT(*) AS n FROM transfers WHERE from_user_id = ?', [a]);
  assert.equal(Number(n.n), 1);
  assert.deepEqual(await ledgerMatches(), []);
});

test('ALLI held in ALLI Run moves between members, with history on both sides', async () => {
  const a = await makeUser(t, { email: 'al-a@x.com', username: 'alia' });
  const b = await makeUser(t, { email: 'al-b@x.com', username: 'alib' });
  await giveAlli(a, '1000');
  const r = await send(a, b, '250.5', 'ALLI');
  assert.equal(r.currency, 'ALLI');
  assert.equal(Number(await alliOf(a)), 749.5);
  assert.equal(Number(await alliOf(b)), 250.5);
  const [out] = await alliHistory(t.db, a);
  const [inn] = await alliHistory(t.db, b);
  assert.deepEqual([out.kind, out.amount, out.balanceAfter, out.counterparty], ['transfer_out', '250.5', '749.5', 'alib']);
  assert.deepEqual([inn.kind, inn.amount, inn.balanceAfter, inn.counterparty], ['transfer_in', '250.5', '250.5', 'alia']);
  await assert.rejects(() => send(a, b, '5000', 'ALLI'), /Not enough ALLI/);
  assert.equal(Number(await alliOf(a)), 749.5, 'a refused transfer changes nothing');
  assert.equal(Number(await alliOf(b)), 250.5);
});

test('rules: not to yourself, not to a suspended member, the minimum, and the daily limit', async () => {
  const a = await makeUser(t, { email: 'rl-a@x.com', username: 'rula', balance: '100' });
  const b = await makeUser(t, { email: 'rl-b@x.com', username: 'rulb' });
  await assert.rejects(() => send(a, a, '5'), /your own deposit address/);
  await assert.rejects(() => send(a, b, '0.5'), /minimum transfer is 1 USDT/);
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE id = ?', [b]);
  await assert.rejects(() => send(a, b, '5'), /cannot receive transfers/);
  await t.db.query('UPDATE users SET suspended_at = NULL WHERE id = ?', [b]);

  await settings({ dailyTransferLimit: '30' });
  await send(a, b, '20');
  await assert.rejects(() => send(a, b, '11'), /daily transfer limit of 30/);
  await send(a, b, '10');
  await settings({ dailyTransferLimit: '0', minTransfer: '5' });
  await assert.rejects(() => send(a, b, '4'), /minimum transfer is 5 USDT/);
  await settings({ minTransfer: '1' });
});

test('an address that is not a member\'s is still an ordinary withdrawal that waits for review', async () => {
  await settings({ withdrawalsEnabled: true, minWithdrawal: '1', withdrawalFee: '0' });
  const a = await makeUser(t, { email: 'ext-a@x.com', username: 'exta', balance: '30' });
  const w = await requestWithdrawal(t.ctx, { userId: a, toAddress: Wallet.createRandom().address, amount: '10' });
  assert.equal(w.status, 'pending_review');
  assert.equal(w.transfer, undefined);
  await settings({ withdrawalsEnabled: false });
});

test('the same rule as a withdrawal: until a membership, only what you deposited yourself can be sent; what you receive does not count', async () => {
  await settings({ freeTierWithdrawals: false });
  try {
    const a = await makeUser(t, { email: 'ft-a@x.com', username: 'fta', balance: '100' }); // bonus credit, no deposit
    const b = await makeUser(t, { email: 'ft-b@x.com', username: 'ftb' });
    await assert.rejects(() => send(a, b, '10'), /Until you buy a membership you can send only USDT you deposited yourself/);
    assert.equal(await balance(t, a), '100.000000000000000000');

    // Their own deposit can go, and only that much.
    await t.db.query("INSERT INTO deposits (user_id, tx_hash, log_index, block_number, from_address, amount) VALUES (?, ?, 0, 1, ?, 30)", [a, `0x${'ab'.repeat(32)}`, Wallet.createRandom().address]);
    await withTx(t.db, (conn) => post(conn, { userId: a, amount: toUnits('30'), kind: 'deposit', refType: 'deposit', refId: 1 }));
    await send(a, b, '30');
    await assert.rejects(() => send(a, b, '1'), /Until you buy a membership/);
    // What b received is not theirs to send on until they buy a membership.
    const c = await makeUser(t, { email: 'ft-c@x.com', username: 'ftc' });
    await assert.rejects(() => send(b, c, '5'), /Until you buy a membership/);

    // A membership lifts the rule.
    await withTx(t.db, (conn) => post(conn, { userId: a, amount: toUnits('25'), kind: 'adjustment' }));
    await buyMembership(t.db, { userId: a });
    await send(a, c, '20');
    assert.equal(await balance(t, c), '20.000000000000000000');
  } finally { await settings({ freeTierWithdrawals: true }); }
});

test('the same request key sends once', async () => {
  const a = await makeUser(t, { email: 'id-a@x.com', username: 'ida', balance: '40' });
  const b = await makeUser(t, { email: 'id-b@x.com', username: 'idb' });
  const first = await send(a, b, '15', 'USDT', 'key-1');
  const again = await send(a, b, '15', 'USDT', 'key-1');
  assert.equal(again.duplicate, true);
  assert.equal(again.id, first.id);
  assert.equal(await balance(t, a), '25.000000000000000000');
  assert.equal(await balance(t, b), '15.000000000000000000');
});

test('through the API: the withdrawal request, the history on both sides, the account info and the back office list', async () => {
  const { cookie: ca } = await login(t, 'api-a@x.com');
  const { cookie: cb } = await login(t, 'api-b@x.com');
  const [[ua]] = await t.db.query("SELECT id FROM users WHERE email = 'api-a@x.com'");
  const [[ub]] = await t.db.query("SELECT id, deposit_address FROM users WHERE email = 'api-b@x.com'");
  await t.db.query("UPDATE users SET username = 'apia' WHERE id = ?", [ua.id]);
  await t.db.query("UPDATE users SET username = 'apib' WHERE id = ?", [ub.id]);
  await withTx(t.db, (conn) => post(conn, { userId: ua.id, amount: toUnits('60'), kind: 'adjustment' }));

  const me = (await req('GET', '/api/me', ca)).json();
  assert.equal(me.transfers.enabled, true);
  assert.deepEqual(me.transfers.usdt, { min: '1', dailyLimit: '0' });

  const res = await req('POST', '/api/me/withdrawals', ca, { toAddress: ub.deposit_address, amount: '18' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().transfer, true);
  assert.equal(res.json().status, 'sent');

  const sentTx = (await req('GET', '/api/me/transactions', ca)).json().find((x) => x.kind === 'transfer_out');
  assert.deepEqual([Number(sentTx.amount), sentTx.from_username], [-18, 'apib']);
  const gotTx = (await req('GET', '/api/me/transactions', cb)).json().find((x) => x.kind === 'transfer_in');
  assert.deepEqual([Number(gotTx.amount), gotTx.from_username], [18, 'apia']);

  const sent = (await req('GET', '/api/me/transfers', ca)).json();
  assert.deepEqual(sent.map((x) => [x.direction, x.counterparty, x.amount, x.currency]), [['sent', 'apib', '18', 'USDT']]);
  const got = (await req('GET', '/api/me/transfers', cb)).json();
  assert.deepEqual(got.map((x) => [x.direction, x.counterparty]), [['received', 'apia']]);

  await makeUser(t, { email: 'api-boss@x.com', username: 'apiboss' });
  const { cookie: boss } = await staffLogin(t, 'api-boss@x.com');
  const list = (await req('GET', '/api/admin/transfers', boss)).json();
  assert.ok(list.totals.count >= 1);
  const mine = list.rows.find((x) => x.from_username === 'apia');
  assert.deepEqual([mine.to_username, mine.amount, mine.currency], ['apib', '18', 'USDT']);
  assert.equal((await req('GET', '/api/admin/transfers', ca)).statusCode, 403, 'members cannot read it');
});

test('the back office can turn it on and set the limits; bad numbers are refused', async () => {
  const { cookie } = await (async () => { await makeUser(t, { email: 'set-boss@x.com', username: 'setboss' }); return staffLogin(t, 'set-boss@x.com'); })();
  const cur = (await req('GET', '/api/admin/settings', cookie)).json();
  assert.equal(cur.config.transfersEnabled, true);
  const ok = await req('PUT', '/api/admin/settings', cookie, { config: { transfersEnabled: false, minTransfer: '2', dailyAlliTransferLimit: '500' }, note: 'test' });
  assert.equal(ok.statusCode, 200, ok.body);
  const after = (await currentSettings(t.db)).config;
  assert.deepEqual([after.transfersEnabled, after.minTransfer, after.dailyAlliTransferLimit], [false, '2', '500']);
  assert.equal((await req('PUT', '/api/admin/settings', cookie, { config: { minTransfer: '-1' } })).statusCode, 400);
  await settings({ transfersEnabled: true, minTransfer: '1', dailyAlliTransferLimit: '0' });
});

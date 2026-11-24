import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, zeroPadValue, toBeHex } from 'ethers';
import { setup, makeUser, login, staffLogin } from './helpers.js';
import { creditAlliDeposit, backfillAlliDeposits, TRANSFER_TOPIC } from '../src/services/deposits.js';
import { toUnits } from '../src/lib/money.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
const EXTERNAL = Wallet.createRandom().address;
let tx = 0;
const hash = () => `0x${(++tx).toString(16).padStart(64, '0')}`;

/** A member with 1,000 ALLI from stars, two ALLI deposits (2,500 and 500) and one ALLI withdrawal sent (900 + 10 fee). */
async function memberWithAlli(email, username) {
  const id = await makeUser(t, { email, username });
  await t.db.query("UPDATE users SET alli_balance = 1000, wallet_address = ? WHERE id = ?", [Wallet.createRandom().address, id]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after, stars) VALUES (?, 'swap', 1000, 1000, 1000)", [id]);
  await creditAlliDeposit(t.db, { userId: id, txHash: hash(), logIndex: 0, blockNumber: 1, from: EXTERNAL, amount: toUnits('2500') });
  await creditAlliDeposit(t.db, { userId: id, txHash: hash(), logIndex: 0, blockNumber: 2, from: EXTERNAL, amount: toUnits('500') });
  const [w] = await t.db.query(
    `INSERT INTO withdrawals (user_id, currency, to_address, amount, fee, net_amount, status, sent_at, config_version_id)
     VALUES (?, 'ALLI', ?, 910, 10, 900, 'sent', UTC_TIMESTAMP(), (SELECT MAX(id) FROM config_versions))`,
    [id, EXTERNAL],
  );
  await t.db.query("UPDATE users SET alli_balance = alli_balance - 910 WHERE id = ?", [id]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after, withdrawal_id) VALUES (?, 'withdrawal', 910, 3090, ?)", [id, w.insertId]);
  return id;
}

test('back office: ALLI deposited, withdrawn and held across the system, per member in the list, and per member in detail', async () => {
  const id = await memberWithAlli('alli.rep@x.com', 'allirep');
  await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  const { cookie } = await staffLogin(t, 'boss@x.com');

  const d = (await req('GET', '/api/admin/dashboard', cookie)).json();
  assert.equal(d.alli.deposited, '3000');
  assert.equal(d.alli.depositCount, 2);
  assert.equal(d.alli.periodDeposited, '3000');
  assert.equal(d.alli.withdrawn, '900');
  assert.equal(d.alli.withdrawalCount, 1);
  assert.equal(d.alli.withdrawalFees, '10');
  assert.equal(Number(d.period.withdrawalFees), 0, 'an ALLI fee is not USDT revenue');
  assert.equal(d.alli.swapped, '1000');
  assert.equal(d.alli.heldByMembers, '3090');
  assert.equal(d.alli.unswept, '3000');
  assert.equal(d.alli.swept, '0');

  const list = (await req('GET', '/api/admin/members?q=allirep', cookie)).json();
  assert.equal(list.rows[0].alli_balance, '3090.000000000000000000');

  // Member detail: totals by source, the history with transaction hashes, and on-chain ALLI read through the reader.
  const reads = [];
  t.ctx.chainReader = {
    async alliBalance(addr) { reads.push(addr); return toUnits('42'); },
  };
  const m = (await req('GET', `/api/admin/members/${id}`, cookie)).json();
  assert.deepEqual(m.alli.totals, { deposited: '3000', swapped: '1000', withdrawn: '900', pending: '0', unswept: '3000' });
  assert.deepEqual(m.alli.entries.map((e) => e.kind), ['withdrawal', 'deposit', 'deposit', 'swap']);
  assert.ok(m.alli.entries[1].deposit_tx.startsWith('0x'));
  assert.equal(m.onChain.available, true);
  assert.equal(m.onChain.wallet, '42');
  assert.equal(reads[0], m.member.wallet_address);
  assert.ok(m.withdrawals.every((w) => w.currency === 'ALLI'));
  delete t.ctx.chainReader;
  const noChain = (await req('GET', `/api/admin/members/${id}`, cookie)).json();
  assert.deepEqual(noChain.onChain, { available: false, wallet: null, depositAddress: null });
});

test('back office: a missed ALLI deposit is credited from its transaction hash, with the deposits.credit permission', async () => {
  const id = await makeUser(t, { email: 'missed@x.com', username: 'missed' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]);
  const h = `0x${'9'.repeat(64)}`;
  const receipt = {
    hash: h, status: 1, blockNumber: 100,
    logs: [{ address: t.cfg.chain.alliAddress, index: 3, transactionHash: h, blockNumber: 100,
      topics: [TRANSFER_TOPIC, zeroPadValue(EXTERNAL, 32), zeroPadValue(u.deposit_address, 32)], data: toBeHex(750n * 10n ** 18n, 32) }],
  };
  t.ctx.chainReader = { provider: { async getBlockNumber() { return 200; }, async getTransactionReceipt(x) { return x === h ? receipt : null; } } };

  await makeUser(t, { email: 'viewer@x.com', username: 'viewer' });
  const { cookie: viewer } = await staffLogin(t, 'viewer@x.com');
  assert.equal((await req('POST', '/api/admin/deposits/credit-tx', viewer, { txHash: h })).statusCode, 403, 'needs deposits.credit');

  await makeUser(t, { email: 'crediter@x.com', username: 'crediter' });
  const { cookie } = await staffLogin(t, 'crediter@x.com', { permissions: ['deposits.credit'] });
  const dry = (await req('POST', '/api/admin/deposits/credit-tx', cookie, { txHash: h })).json();
  assert.deepEqual(dry.transfers.map((x) => [x.token, x.amount, x.credited]), [['ALLI', '750', false]]);
  const alliOf = async () => (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance;
  assert.equal(await alliOf(), '0.000000000000000000', 'a look-up credits nothing');

  const done = (await req('POST', '/api/admin/deposits/credit-tx', cookie, { txHash: h, confirm: true })).json();
  assert.deepEqual(done.transfers.map((x) => x.credited), [true]);
  assert.equal(await alliOf(), '750.000000000000000000');
  const again = (await req('POST', '/api/admin/deposits/credit-tx', cookie, { txHash: h, confirm: true })).json();
  assert.deepEqual(again.transfers.map((x) => x.credited), [false], 'never twice');
  const [[a]] = await t.db.query("SELECT actor_id FROM audit_log WHERE action = 'deposits.credit_tx' ORDER BY id DESC LIMIT 1");
  const [[staff]] = await t.db.query("SELECT id FROM users WHERE email = 'crediter@x.com'");
  assert.equal(Number(a.actor_id), Number(staff.id), 'audited with the staff member');

  delete t.ctx.chainReader;
  const off = await req('POST', '/api/admin/deposits/credit-tx', cookie, { txHash: h });
  assert.equal(off.statusCode, 409);
  assert.match(off.json().error, /BSC_RPC_URL/);
});

test('members: GET /api/me/alli-wallet gives the ALLI in their own wallet on chain', async () => {
  const id = await memberWithAlli('own@x.com', 'ownwallet');
  const [[u]] = await t.db.query('SELECT wallet_address FROM users WHERE id = ?', [id]);
  t.ctx.chainReader = { async alliBalance(addr) { return addr === u.wallet_address ? toUnits('123.5') : 0n; } };
  const { cookie } = await login(t, 'own@x.com');
  const r = (await req('GET', '/api/me/alli-wallet', cookie)).json();
  assert.deepEqual(r, { available: true, walletAddress: u.wallet_address, wallet: '123.5' });
  delete t.ctx.chainReader;
  assert.deepEqual((await req('GET', '/api/me/alli-wallet', cookie)).json(), { available: false, walletAddress: u.wallet_address, wallet: null });
});

test('wallet page lists who deposited ALLI, and whether each deposit is swept into the hot wallet', async () => {
  const id = await makeUser(t, { email: 'alli.who@x.com', username: 'alliwho' });
  const sender = Wallet.createRandom().address;
  const tx1 = hash();
  const tx2 = hash();
  await creditAlliDeposit(t.db, { userId: id, txHash: tx1, logIndex: 0, blockNumber: 10, from: sender, amount: toUnits('750') });
  await creditAlliDeposit(t.db, { userId: id, txHash: tx2, logIndex: 0, blockNumber: 11, from: sender, amount: toUnits('250') });
  await t.db.query("UPDATE alli_deposits SET swept_at = UTC_TIMESTAMP() WHERE tx_hash = ?", [tx1]);
  await makeUser(t, { email: 'boss2@x.com', username: 'boss2' });
  const { cookie } = await staffLogin(t, 'boss2@x.com');

  const w = (await req('GET', '/api/admin/wallet', cookie)).json();
  const mine = w.alliDeposits.filter((d) => d.email === 'alli.who@x.com');
  assert.equal(mine.length, 2);
  const [newest, oldest] = mine;
  assert.equal(newest.tx_hash, tx2);
  assert.equal(newest.amount, '250');
  assert.equal(newest.from_address, sender);
  assert.equal(newest.swept_at, null, 'not swept yet');
  assert.equal(oldest.amount, '750');
  assert.ok(oldest.swept_at, 'swept');
});

test('backfill finds ALLI sent before the watcher looked for ALLI: dry run changes nothing, confirm credits once', async () => {
  const id = await makeUser(t, { email: 'alli.old@x.com', username: 'allinold' });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]);
  const sender = Wallet.createRandom().address;
  const ALLI = Wallet.createRandom().address;
  const txHash = hash();
  const lg = {
    address: ALLI, topics: [TRANSFER_TOPIC, zeroPadValue(sender, 32), zeroPadValue(u.deposit_address, 32)],
    data: toBeHex(toUnits('1234'), 32), transactionHash: txHash, index: 3, blockNumber: 50,
  };
  const provider = { getBlockNumber: async () => 100, getLogs: async ({ fromBlock, toBlock }) => (fromBlock <= 50 && toBlock >= 50 ? [lg] : []) };
  const chain = { alliAddress: ALLI, confirmations: 3, blockChunk: 1000 };
  const before = async () => Number((await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance);

  const dry = await backfillAlliDeposits({ db: t.db, provider, chain, fromBlock: 1 });
  assert.equal(dry.found.length, 1);
  assert.equal(dry.found[0].amount, '1234');
  assert.equal(await before(), 0);

  const done = await backfillAlliDeposits({ db: t.db, provider, chain, fromBlock: 1, confirm: true });
  assert.equal(done.found[0].credited, true);
  assert.equal(await before(), 1234);

  const again = await backfillAlliDeposits({ db: t.db, provider, chain, fromBlock: 1, confirm: true });
  assert.equal(again.found[0].alreadyCredited, true);
  assert.equal(await before(), 1234, 'not credited twice');
});

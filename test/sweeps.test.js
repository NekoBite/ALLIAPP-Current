import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { setup, makeUser, staffLogin, balance, TEST_MNEMONIC } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { creditDeposit, creditAlliDeposit } from '../src/services/deposits.js';
import { processNextSweep } from '../src/services/sweeps.js';
import { processNextPayout } from '../src/services/payouts.js';
import { requestWithdrawal, approveWithdrawals } from '../src/services/withdrawals.js';
import { depositAccount, seedMatchesXpub } from '../src/lib/sweep.js';
import { toUnits } from '../src/lib/money.js';

let t;
const TREASURY = Wallet.createRandom().address;
const GAS_PRICE = 1_000_000_000n; // 1 gwei
const GAS_LIMIT = 60_000n;
const COST = GAS_PRICE * GAS_LIMIT;

let txn = 0;
const fakeHash = (label) => keccak256(toUtf8Bytes(`${label}-${++txn}`));

/** One in-memory BNB Chain: the treasury hot wallet and the members' deposit addresses. */
function fakeChain({ treasuryBnb = '1', treasuryUsdt = '0' } = {}) {
  const account = depositAccount(TEST_MNEMONIC);
  const chain = {
    head: 1000,
    usdt: new Map(), alli: new Map(), bnb: new Map(), latest: new Map(), pending: new Map(),
    txs: new Map(), receipts: new Map(), broadcasts: [], failBroadcast: null,
    nonce(addr, tag) { return (tag === 'latest' ? this.latest : this.pending).get(addr) ?? 0; },
    sign(from, tx) {
      const raw = `0xraw-${from}-${JSON.stringify(tx, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`;
      const hash = fakeHash(raw);
      this.txs.set(hash, { from, raw, ...tx });
      return { raw, hash };
    },
    send(raw) {
      if (this.failBroadcast) throw new Error(this.failBroadcast);
      this.broadcasts.push(raw);
      const tx = [...this.txs.values()].find((x) => x.raw === raw);
      this.pending.set(tx.from, Math.max(this.nonce(tx.from, 'pending'), tx.nonce + 1));
    },
    mine(hash, status = 1) {
      const tx = this.txs.get(hash);
      this.receipts.set(hash, { status, blockNumber: this.head });
      this.latest.set(tx.from, Math.max(this.nonce(tx.from, 'latest'), tx.nonce + 1));
      if (status !== 1) return;
      if (tx.kind === 'gas') {
        this.bnb.set(tx.to, (this.bnb.get(tx.to) ?? 0n) + tx.value);
        this.bnb.set(tx.from, this.bnb.get(tx.from) - tx.value - 21000n * GAS_PRICE);
      } else {
        const book = tx.kind === 'alli' ? this.alli : this.usdt;
        book.set(tx.from, book.get(tx.from) - tx.amount);
        book.set(tx.to, (book.get(tx.to) ?? 0n) + tx.amount);
        this.bnb.set(tx.from, this.bnb.get(tx.from) - COST);
      }
    },
  };
  chain.bnb.set(TREASURY, toUnits(treasuryBnb));
  chain.usdt.set(TREASURY, toUnits(treasuryUsdt));

  const treasury = {
    address: TREASURY,
    getNativeBalance: async () => chain.bnb.get(TREASURY),
    getUsdtBalance: async () => chain.usdt.get(TREASURY) ?? 0n,
    getBlockNumber: async () => chain.head,
    getNonce: async (tag) => chain.nonce(TREASURY, tag),
    signNative: async ({ to, value, nonce }) => chain.sign(TREASURY, { kind: 'gas', to, value, nonce }),
    signTransfer: async ({ to, amount, nonce }) => chain.sign(TREASURY, { kind: 'usdt', to, amount, nonce }),
    broadcast: async (raw) => chain.send(raw),
    getReceipt: async (hash) => chain.receipts.get(hash) ?? null,
  };
  const deposits = {
    alliAddress: '0x00000000000000000000000000000000000a11e1',
    addressFor: (index) => account.derivePath(`0/${index}`).address,
    getUsdtBalance: async (addr) => chain.usdt.get(addr) ?? 0n,
    getAlliBalance: async (addr) => chain.alli.get(addr) ?? 0n,
    getNativeBalance: async (addr) => chain.bnb.get(addr) ?? 0n,
    getNonce: async (addr, tag) => chain.nonce(addr, tag),
    getBlockNumber: async () => chain.head,
    quoteSweep: async () => ({ gasLimit: GAS_LIMIT, gasPrice: GAS_PRICE, cost: COST }),
    signSweep: async ({ token = 'USDT', index, to, amount, nonce }) =>
      chain.sign(account.derivePath(`0/${index}`).address, { kind: token === 'ALLI' ? 'alli' : 'usdt', to, amount, nonce }),
    broadcast: async (raw) => chain.send(raw),
    getReceipt: async (hash) => chain.receipts.get(hash) ?? null,
  };
  return { chain, treasury, deposits };
}

const opts = { treasuryAddress: TREASURY, confirmations: 2, minUsdt: toUnits('1'), maxAttempts: 2 };
const sweepOf = async (id) => (await t.db.query('SELECT * FROM sweeps WHERE id = ?', [id]))[0][0];
let n = 0;
async function depositFor(c, amount) {
  const id = await makeUser(t, { email: `s${++n}@x.com`, username: `sweep_${n}` });
  const [[u]] = await t.db.query('SELECT deposit_address FROM users WHERE id = ?', [id]);
  await creditDeposit(t.db, { userId: id, txHash: fakeHash('dep'), logIndex: 0, blockNumber: 1, from: Wallet.createRandom().address, amount: toUnits(amount) });
  c.chain.usdt.set(u.deposit_address, (c.chain.usdt.get(u.deposit_address) ?? 0n) + toUnits(amount));
  return { id, address: u.deposit_address };
}

before(async () => { t = await setup(); });
after(async () => { await t.close(); });
beforeEach(async () => {
  // Each test starts with nothing in flight.
  await t.db.query("UPDATE sweeps SET status = 'failed' WHERE status IN ('ready','funding','sweeping')");
  await t.db.query('UPDATE deposits SET swept_at = UTC_TIMESTAMP() WHERE swept_at IS NULL');
  await t.db.query('UPDATE alli_deposits SET swept_at = UTC_TIMESTAMP() WHERE swept_at IS NULL');
  await t.db.query("UPDATE withdrawals SET status = 'cancelled' WHERE status IN ('pending_review','approved','sending')");
});

test('the deposit seed gives the same addresses as the server\'s xpub; another seed does not', () => {
  assert.equal(seedMatchesXpub(TEST_MNEMONIC, t.cfg.depositXpub), true);
  assert.equal(seedMatchesXpub('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', t.cfg.depositXpub), false);
});

test('a sweep: the treasury sends gas, the deposit address sends its USDT to the treasury, deposits are marked swept', async () => {
  const c = fakeChain();
  const m = await depositFor(c, '25');
  const before = await balance(t, m.id);

  let r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(r.action, 'created');
  const id = r.id;

  r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(r.action, 'gas_broadcast', 'no BNB in the deposit address: gas first');
  let s = await sweepOf(id);
  assert.equal(s.status, 'funding');
  const gasTx = c.chain.txs.get(s.gas_tx_hash);
  assert.equal(gasTx.from, TREASURY);
  assert.equal(gasTx.to, m.address);
  assert.equal(gasTx.value, (COST * 120n) / 100n, 'what the transfer costs, plus 20%');

  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'waiting_gas');
  c.chain.mine(s.gas_tx_hash);
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'confirming_gas');
  c.chain.head += 1;
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'funded');

  r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(r.action, 'sweep_broadcast');
  s = await sweepOf(id);
  const sweepTx = c.chain.txs.get(s.sweep_tx_hash);
  assert.equal(sweepTx.from, m.address);
  assert.equal(sweepTx.to, TREASURY);
  assert.equal(sweepTx.amount, toUnits('25'));

  c.chain.mine(s.sweep_tx_hash);
  c.chain.head += 2;
  r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(r.action, 'swept');
  s = await sweepOf(id);
  assert.equal(s.status, 'swept');
  assert.equal(s.gas_total, '0.000072000000000000');
  const [[d]] = await t.db.query('SELECT swept_at, sweep_id FROM deposits WHERE user_id = ?', [m.id]);
  assert.ok(d.swept_at);
  assert.equal(Number(d.sweep_id), id);
  assert.equal(c.chain.usdt.get(TREASURY), toUnits('25'));
  assert.equal(await balance(t, m.id), before, 'the member\'s balance does not change');
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'idle');
});

test('ALLI: deposited ALLI is swept to the hot wallet after the USDT, gas first, and its deposits are marked swept', async () => {
  const c = fakeChain();
  const m = await depositFor(c, '10'); // USDT too, at the same address
  await creditAlliDeposit(t.db, { userId: m.id, txHash: fakeHash('alli'), logIndex: 0, blockNumber: 1, from: Wallet.createRandom().address, amount: toUnits('5000') });
  c.chain.alli.set(m.address, toUnits('5000'));
  const alliBefore = (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [m.id]))[0][0].alli_balance;

  // Runs a sweep to the end, mining each transaction as it is broadcast.
  const runSweep = async () => {
    const created = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
    assert.equal(created.action, 'created');
    for (let i = 0; i < 20; i++) {
      const r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
      const s = await sweepOf(created.id);
      if (r.action === 'gas_broadcast') c.chain.mine(s.gas_tx_hash);
      if (r.action === 'sweep_broadcast') c.chain.mine(s.sweep_tx_hash);
      c.chain.head += 1;
      if (r.action === 'swept') return { created, swept: r, sweep: await sweepOf(created.id) };
    }
    throw new Error('the sweep did not finish');
  };

  const usdt = await runSweep();
  assert.equal(usdt.created.currency, 'USDT', 'USDT first');
  const alli = await runSweep();
  assert.equal(alli.created.currency, 'ALLI');
  assert.equal(alli.swept.amount, '5000');
  assert.equal(alli.sweep.currency, 'ALLI');
  const tx = c.chain.txs.get(alli.sweep.sweep_tx_hash);
  assert.deepEqual([tx.kind, tx.from, tx.to, tx.amount], ['alli', m.address, TREASURY, toUnits('5000')]);
  assert.equal(c.chain.alli.get(TREASURY), toUnits('5000'), 'the hot wallet holds the ALLI now');
  assert.equal(c.chain.alli.get(m.address), 0n);

  const [[d]] = await t.db.query('SELECT swept_at, sweep_id FROM alli_deposits WHERE user_id = ?', [m.id]);
  assert.ok(d.swept_at);
  assert.equal(Number(d.sweep_id), alli.created.id);
  const [[usdtDep]] = await t.db.query('SELECT sweep_id FROM deposits WHERE user_id = ?', [m.id]);
  assert.equal(Number(usdtDep.sweep_id), usdt.created.id, 'each token marks its own deposits');
  assert.equal((await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [m.id]))[0][0].alli_balance, alliBefore, 'the member keeps their ALLI balance');
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'idle');

  // Below the ALLI minimum, the address is left alone.
  await creditAlliDeposit(t.db, { userId: m.id, txHash: fakeHash('alli'), logIndex: 0, blockNumber: 2, from: Wallet.createRandom().address, amount: toUnits('0.5') });
  c.chain.alli.set(m.address, toUnits('0.5'));
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'idle');
});

test('a sweep moves only what was credited: tokens that were never credited stay at the address for the deposit check', async () => {
  const c = fakeChain();
  const m = await depositFor(c, '10');
  // 15 more USDT arrived that the watcher never credited (a missed deposit).
  c.chain.usdt.set(m.address, c.chain.usdt.get(m.address) + toUnits('15'));
  const created = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(created.action, 'created');
  assert.equal(created.amount, '10', 'the sweep is for the credited 10, not the 25 on the chain');
  c.chain.bnb.set(m.address, COST * 2n); // has its gas already
  const r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(r.action, 'sweep_broadcast');
  const s = await sweepOf(created.id);
  assert.equal(c.chain.txs.get(s.sweep_tx_hash).amount, toUnits('10'));
  c.chain.mine(s.sweep_tx_hash); c.chain.head += 2;
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'swept');
  assert.equal(c.chain.usdt.get(m.address), toUnits('15'), 'the uncredited 15 is still at the address, where the check sees it');
});

test('a deposit address that already has the gas is swept without sending more', async () => {
  const c = fakeChain();
  const m = await depositFor(c, '10');
  c.chain.bnb.set(m.address, COST * 2n);
  await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'sweep_broadcast');
  assert.equal([...c.chain.txs.values()].filter((x) => x.kind === 'gas').length, 0);
});

test('a crash after saving but before broadcasting re-sends the same gas transaction, never a second one', async () => {
  const c = fakeChain();
  await depositFor(c, '10');
  const { id } = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  c.chain.failBroadcast = 'connection reset';
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'broadcast_error');
  c.chain.failBroadcast = null;
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'waiting_gas');
  const gas = [...c.chain.txs.values()].filter((x) => x.kind === 'gas');
  assert.equal(gas.length, 1, 'signed once');
  assert.deepEqual(c.chain.broadcasts, [gas[0].raw]);
  assert.equal((await sweepOf(id)).status, 'funding');
});

test('a dropped gas transfer is retried; after the last attempt the sweep waits for staff and the member is skipped', async () => {
  const c = fakeChain();
  const m = await depositFor(c, '10');
  const { id } = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'gas_broadcast');
    // Something else took the treasury's nonce: ours can never be mined.
    c.chain.latest.set(TREASURY, c.chain.nonce(TREASURY, 'pending'));
    const r = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
    assert.equal(r.action, attempt < 2 ? 'retry' : 'failed');
  }
  const s = await sweepOf(id);
  assert.equal(s.status, 'failed');
  assert.match(s.error, /dropped/);
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'idle', 'not retried by itself');

  // A newer deposit brings the member back.
  await creditDeposit(t.db, { userId: m.id, txHash: fakeHash('dep'), logIndex: 0, blockNumber: 2, from: Wallet.createRandom().address, amount: toUnits('5') });
  c.chain.usdt.set(m.address, c.chain.usdt.get(m.address) + toUnits('5'));
  const again = await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal(again.action, 'created');
  assert.equal(again.amount, '15');
});

test('the treasury short of BNB: nothing is signed, and the back office is told why', async () => {
  const c = fakeChain({ treasuryBnb: '0.0001' });
  await depositFor(c, '10');
  await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  const r = await processNextSweep(t.ctx, c.treasury, c.deposits, { ...opts, minTreasuryBnb: toUnits('0.005') });
  assert.equal(r.action, 'insufficient_gas');
  assert.equal(c.chain.txs.size, 0);
  const [[st]] = await t.db.query("SELECT value FROM worker_state WHERE name = 'sweep.status'");
  assert.match(JSON.parse(st.value).message, /hot wallet needs more BNB/);
});

test('a little USDT is not worth the gas: below the minimum, the address is left alone', async () => {
  const c = fakeChain();
  await depositFor(c, '0.5');
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'idle');
});

test('a seed that does not match the members\' deposit addresses stops sweeping before anything is signed', async () => {
  const c = fakeChain();
  await depositFor(c, '10');
  const wrong = depositAccount('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about');
  const r = await processNextSweep(t.ctx, c.treasury, { ...c.deposits, addressFor: (i) => wrong.derivePath(`0/${i}`).address }, opts);
  assert.equal(r.action, 'seed_mismatch');
  assert.equal(c.chain.txs.size, 0);
});

test('the treasury signs one thing at a time: withdrawals wait for a gas transfer, gas waits for a withdrawal', async () => {
  const c = fakeChain({ treasuryUsdt: '500' });
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, withdrawalsEnabled: true, minWithdrawal: '10', withdrawalFee: '0', autoApproveBelow: '0' } });
  const admin = await makeUser(t, { email: 'w-admin@x.com', username: 'wadmin' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE id = ?", [admin]);
  const [[adminUser]] = await t.db.query('SELECT * FROM users WHERE id = ?', [admin]);
  const payee = await makeUser(t, { email: 'payee@x.com', username: 'payee', balance: '100' });

  await depositFor(c, '10');
  await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'gas_broadcast');

  const w = await requestWithdrawal(t.ctx, { userId: payee, toAddress: Wallet.createRandom().address, amount: '20' });
  await approveWithdrawals(t.ctx, adminUser, { ids: [w.id] });
  assert.equal((await processNextPayout(t.ctx, c.treasury)).action, 'waiting_sweep');

  // Gas lands; the withdrawal goes next, and while it is sending no new gas transfer starts.
  const [[s]] = await t.db.query("SELECT * FROM sweeps WHERE status = 'funding'");
  c.chain.mine(s.gas_tx_hash); c.chain.head += 2;
  await processNextSweep(t.ctx, c.treasury, c.deposits, opts);
  assert.equal((await processNextPayout(t.ctx, c.treasury)).action, 'broadcast');

  await depositFor(c, '10');
  // The first sweep still has gas to sweep with; finish it so the second one needs gas.
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'sweep_broadcast');
  const [[s1]] = await t.db.query("SELECT * FROM sweeps WHERE status = 'sweeping'");
  c.chain.mine(s1.sweep_tx_hash); c.chain.head += 2;
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'swept');
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'created');
  assert.equal((await processNextSweep(t.ctx, c.treasury, c.deposits, opts)).action, 'waiting_treasury');
});

test('the first treasury address from the back office: superadmin only, typed twice, once, audited and announced', async () => {
  await t.db.query('DELETE FROM treasury_changes');
  await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  const boss = (await staffLogin(t, 'boss@x.com', { role: 'superadmin' })).cookie;
  await makeUser(t, { email: 'helper2@x.com', username: 'helper2' });
  const helper = (await staffLogin(t, 'helper2@x.com', { permissions: ['wallet.view'] })).cookie;
  const req = (cookie, body) => t.app.inject({ method: 'POST', url: '/api/admin/treasury/initial', headers: { cookie }, payload: body });
  const addr = '0xF59Ea9acD9fE1280d4055Df254204A21d54FFe88';

  assert.equal((await req(helper, { address: addr, confirm: addr })).statusCode, 403);
  const typo = await req(boss, { address: addr, confirm: addr.replace('88', '89') });
  assert.equal(typo.statusCode, 400);
  assert.match(typo.json().error, /do not match/);
  assert.equal((await req(boss, { address: 'not-an-address', confirm: 'not-an-address' })).statusCode, 400);

  const ok = await req(boss, { address: addr.toLowerCase(), confirm: addr });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().address, addr, 'stored checksummed');
  const again = await req(boss, { address: addr, confirm: addr });
  assert.equal(again.statusCode, 400);
  assert.match(again.json().error, /already set/);

  const wallet = (await t.app.inject({ method: 'GET', url: '/api/admin/wallet', headers: { cookie: boss } })).json();
  assert.equal(wallet.treasury.address, addr);
  assert.ok(wallet.sweeps.totals);
  assert.ok(await t.db.query("SELECT id FROM audit_log WHERE action = 'treasury.initial'").then(([r]) => r.length));
  assert.ok(t.sent.some((m) => /treasury address set/.test(m.subject) && m.text.includes(addr)));
});

test('Sweep now: a superadmin leaves a request the worker takes once', async () => {
  const { requestSweep, takeSweepRequest } = await import('../src/services/sweeps.js');
  assert.equal(await takeSweepRequest(t.db), false, 'nothing requested yet');
  await requestSweep(t.db);
  await requestSweep(t.db); // asking twice is one request
  assert.equal(await takeSweepRequest(t.db), true);
  assert.equal(await takeSweepRequest(t.db), false, 'taken once');
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Wallet, keccak256, toUtf8Bytes, zeroPadValue, AbiCoder } from 'ethers';
import { setup, makeUser } from './helpers.js';
import { reconcileDeposits, tokenBalances, unexplainedEmail, MULTICALL3 } from '../src/services/reconcile.js';
import { creditDeposit, creditAlliDeposit, depositStatus, recordDepositStatus, TRANSFER_TOPIC } from '../src/services/deposits.js';
import { toUnits } from '../src/lib/money.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const USDT = Wallet.createRandom().address;
const ALLI = Wallet.createRandom().address;
const HEAD = 100_000;
const NOW_S = Math.floor(Date.now() / 1000);
const tsOf = (n) => NOW_S - (HEAD - n) * 3; // one block every 3 s, the head is now
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)']);
const MC = new Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);
const chain = { usdtAddress: USDT, alliAddress: ALLI, confirmations: 2, blockChunk: 1000, startBlock: 0 };
let n = 0;
const hash = () => keccak256(toUtf8Bytes(`tx-${++n}`));

/** A chain with token balances and Transfer logs; `rangeCap` refuses wider eth_getLogs, `noMulticall` has no Multicall3. */
function fakeChain({ rangeCap = Infinity, noMulticall = false } = {}) {
  const bal = new Map();
  const logs = [];
  const k = (token, a) => `${token.toLowerCase()}:${a.toLowerCase()}`;
  const c = {
    calls: { multicall: 0, single: 0 }, getLogsCalls: 0,
    give(token, to, amount, { block = HEAD - 100, log = true } = {}) {
      bal.set(k(token, to), (bal.get(k(token, to)) ?? 0n) + toUnits(amount));
      if (!log) return null;
      const h = hash();
      logs.push({
        address: token, blockNumber: block, transactionHash: h, index: 0,
        topics: [TRANSFER_TOPIC, zeroPadValue(Wallet.createRandom().address, 32), zeroPadValue(to, 32)],
        data: AbiCoder.defaultAbiCoder().encode(['uint256'], [toUnits(amount)]),
      });
      return h;
    },
    provider: {
      getBlockNumber: async () => HEAD,
      getBlock: async (b) => ({ timestamp: tsOf(b) }),
      async call({ to, data }) {
        if (to === MULTICALL3) {
          if (noMulticall) throw new Error('call revert exception');
          c.calls.multicall += 1;
          const [calls] = MC.decodeFunctionData('aggregate3', data);
          const out = calls.map((x) => {
            const [owner] = ERC20.decodeFunctionData('balanceOf', x.callData);
            return [true, ERC20.encodeFunctionResult('balanceOf', [bal.get(k(x.target, owner)) ?? 0n])];
          });
          return MC.encodeFunctionResult('aggregate3', [out]);
        }
        c.calls.single += 1;
        const [owner] = ERC20.decodeFunctionData('balanceOf', data);
        return ERC20.encodeFunctionResult('balanceOf', [bal.get(k(to, owner)) ?? 0n]);
      },
      async getLogs({ address, fromBlock, toBlock, topics }) {
        c.getLogsCalls += 1;
        if (toBlock - fromBlock + 1 > rangeCap) throw Object.assign(new Error('block range is too wide'), { code: -32005 });
        return logs.filter((l) => l.address.toLowerCase() === String(address).toLowerCase() && l.blockNumber >= fromBlock
          && l.blockNumber <= toBlock && l.topics[2].toLowerCase() === topics[2].toLowerCase());
      },
    },
  };
  return c;
}

async function member() {
  const id = await makeUser(t, { email: `rc${++n}@x.com`, username: `rc_${n}` });
  const [[u]] = await t.db.query('SELECT deposit_address, alli_balance FROM users WHERE id = ?', [id]);
  return { id, address: u.deposit_address };
}
const alliOf = async (id) => (await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance;
const quiet = { info() {}, error() {}, warn() {} };
// Each test looks only at its own members: earlier tests' members are marked swept so they do not show up again.
async function sweepAll() {
  await t.db.query('UPDATE deposits SET swept_at = UTC_TIMESTAMP() WHERE swept_at IS NULL');
  await t.db.query('UPDATE alli_deposits SET swept_at = UTC_TIMESTAMP() WHERE swept_at IS NULL');
}

test('an ALLI deposit the watcher missed is found and credited once; nothing else is touched', async () => {
  await sweepAll();
  const c = fakeChain();
  const m = await member();
  const other = await member();
  const tx = c.give(ALLI, m.address, '8600');
  // other: a USDT deposit that was credited normally, so it adds up and is not scanned.
  const h = c.give(USDT, other.address, '30');
  await creditDeposit(t.db, { userId: other.id, txHash: h, logIndex: 0, blockNumber: HEAD - 100, from: other.address, amount: toUnits('30') });

  const r = await reconcileDeposits({ db: t.db, provider: c.provider, chain, log: quiet });
  assert.deepEqual(r.credited.map((x) => [x.userId, x.token, x.amount, x.txHash]), [[m.id, 'ALLI', '8600', tx]]);
  assert.equal(r.unexplained.length, 0);
  assert.equal(String(await alliOf(m.id)).replace(/\.0+$/, ''), '8600');
  const [[d]] = await t.db.query('SELECT user_id, amount FROM alli_deposits WHERE tx_hash = ?', [tx.toLowerCase()]);
  assert.equal(Number(d.user_id), m.id);
  const [[note]] = await t.db.query("SELECT title FROM notifications WHERE user_id = ? AND kind = 'deposit'", [m.id]);
  assert.match(note.title, /8,600 ALLI deposit received/);

  const again = await reconcileDeposits({ db: t.db, provider: c.provider, chain, log: quiet });
  assert.equal(again.credited.length, 0, 'never twice');
  assert.equal(String(await alliOf(m.id)).replace(/\.0+$/, ''), '8600');
});

test('a preview credits nothing and saves nothing', async () => {
  await sweepAll();
  const c = fakeChain();
  const m = await member();
  c.give(USDT, m.address, '25');
  await t.db.query("DELETE FROM worker_state WHERE name = 'deposits.reconcile'");
  const r = await reconcileDeposits({ db: t.db, provider: c.provider, chain, confirm: false, log: quiet });
  assert.deepEqual(r.credited.map((x) => [x.userId, x.token, x.amount, x.credited]), [[m.id, 'USDT', '25', false]]);
  assert.equal(r.unexplained.length, 0, 'what it would credit is not called unexplained');
  const [[{ n: rows }]] = await t.db.query('SELECT COUNT(*) AS n FROM deposits WHERE user_id = ?', [m.id]);
  assert.equal(rows, 0);
  const [[st]] = await t.db.query("SELECT COUNT(*) AS n FROM worker_state WHERE name = 'deposits.reconcile'");
  assert.equal(st.n, 0);
});

test('what no transfer explains is reported once by email and shown in the back office, and never credited', async () => {
  await sweepAll();
  const c = fakeChain();
  const m = await member();
  c.give(ALLI, m.address, '50');
  c.give(ALLI, m.address, '20', { log: false }); // on the chain with no Transfer the check can read
  const alerts = [];
  const memory = {};
  const r = await reconcileDeposits({ db: t.db, provider: c.provider, chain, memory, log: quiet, alert: async (items) => alerts.push(items) });
  assert.equal(r.credited.length, 1);
  assert.deepEqual(r.unexplained.map((x) => [x.userId, x.token, x.difference]), [[m.id, 'ALLI', '20']]);
  assert.equal(String(await alliOf(m.id)).replace(/\.0+$/, ''), '50', 'only the explained 50 is credited');
  await reconcileDeposits({ db: t.db, provider: c.provider, chain, memory, log: quiet, alert: async (items) => alerts.push(items) });
  assert.equal(alerts.length, 1, 'the same discrepancy is emailed once');

  await recordDepositStatus(t.db, { okAt: new Date().toISOString(), head: HEAD, confirmations: 2, tokens: ['USDT', 'ALLI'] });
  const s = await depositStatus(t.db);
  assert.match(s.warning, /1 deposit address holds more than was credited/);
  assert.match(s.warning, new RegExp(`@rc_\\d+ 20 ALLI`));
  assert.equal(s.reconcile.unexplained.length, 1);
  const mail = unexplainedEmail(alerts[0]);
  assert.match(mail.subject, /1 deposit address holds more than was credited/);
  assert.match(mail.text, /50 credited, 20 ALLI not explained/);
});

test('balances: Multicall3 when the chain has it, one by one when it does not', async () => {
  const addrs = [Wallet.createRandom().address, Wallet.createRandom().address];
  const a = fakeChain();
  a.give(USDT, addrs[0], '3', { log: false });
  let b = await tokenBalances(a.provider, USDT, addrs);
  assert.equal(b.get(addrs[0]), toUnits('3'));
  assert.equal(b.get(addrs[1]), 0n);
  assert.deepEqual(a.calls, { multicall: 1, single: 0 });
  const nb = fakeChain({ noMulticall: true });
  nb.give(USDT, addrs[1], '4', { log: false });
  b = await tokenBalances(nb.provider, USDT, addrs);
  assert.equal(b.get(addrs[1]), toUnits('4'));
  assert.equal(nb.calls.single, 2);
});

test('an RPC that caps the block range: the history is read in smaller ranges', async () => {
  await sweepAll();
  const c = fakeChain({ rangeCap: 300 });
  const m = await member();
  c.give(USDT, m.address, '12', { block: HEAD - 1000 }); // after sign-up (an hour of blocks before it is read too)
  const r = await reconcileDeposits({ db: t.db, provider: c.provider, chain, log: quiet });
  assert.deepEqual(r.credited.map((x) => x.amount), ['12']);
});

test('a deposit address that adds up is not scanned at all', async () => {
  await sweepAll();
  const c = fakeChain();
  const m = await member();
  const h = c.give(USDT, m.address, '10');
  await creditDeposit(t.db, { userId: m.id, txHash: h, logIndex: 0, blockNumber: HEAD - 100, from: m.address, amount: toUnits('10') });
  const h2 = c.give(ALLI, m.address, '5');
  await creditAlliDeposit(t.db, { userId: m.id, txHash: h2, logIndex: 0, blockNumber: HEAD - 100, from: m.address, amount: toUnits('5') });
  const before = c.getLogsCalls;
  const r = await reconcileDeposits({ db: t.db, provider: c.provider, chain, log: quiet });
  assert.equal(r.credited.length, 0);
  assert.equal(c.getLogsCalls, before, 'no history read');
});

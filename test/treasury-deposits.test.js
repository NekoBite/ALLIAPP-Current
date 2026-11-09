import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, zeroPadValue, toBeHex } from 'ethers';
import { setup, makeUser, login, balance } from './helpers.js';
import { totpAt, decrypt } from '../src/lib/crypto.js';
import { currentTreasury, setInitialTreasury } from '../src/services/treasury.js';
import { scanDeposits, TRANSFER_TOPIC } from '../src/services/deposits.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const totpNow = (secret) => totpAt(secret, Math.floor(Date.now() / 30_000));

async function superadminSession() {
  const id = await makeUser(t, { email: 'root@x.com', username: 'rootadmin' });
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE id = ?", [id]);
  const { cookie } = await login(t, 'root@x.com');
  const setupRes = (await t.app.inject({ method: 'POST', url: '/api/admin/2fa/setup', headers: { cookie } })).json();
  const ok = await t.app.inject({
    method: 'POST', url: '/api/admin/2fa/confirm', headers: { cookie }, payload: { code: totpNow(setupRes.secret) },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  return { id, cookie, secret: setupRes.secret };
}

test('treasury change: needs the new wallet\'s signature + 2FA, then waits before taking effect', async () => {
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
  let r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: wrongSig, totpCode: totpNow(sa.secret) });
  assert.equal(r.statusCode, 400);

  // Wrong 2FA -> refused
  const sig = await newWallet.signMessage(ch.message);
  r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: sig, totpCode: '000000' === totpNow(sa.secret) ? '111111' : '000000' });
  assert.equal(r.statusCode, 403);

  r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: sig, totpCode: totpNow(sa.secret) });
  assert.equal(r.statusCode, 200, r.body);
  const changeId = r.json().id;

  // Still the old address during the waiting period, and every superadmin was emailed.
  assert.equal((await currentTreasury(t.db)).address, '0x000000000000000000000000000000000000dEaD');
  assert.ok(t.sent.some((m) => m.to === 'root@x.com' && /treasury address change requested/.test(m.subject)));

  // Nonce is single-use
  r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: sig, totpCode: totpNow(sa.secret) });
  assert.equal(r.statusCode, 400);

  // Fast-forward past the delay
  await t.db.query('UPDATE treasury_changes SET effective_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [changeId]);
  assert.equal((await currentTreasury(t.db)).address, newWallet.address);
});

test('a pending treasury change can be cancelled', async () => {
  const [[sa]] = await t.db.query("SELECT * FROM users WHERE email = 'root@x.com'");
  const { cookie } = await login(t, 'root@x.com');
  const secret = decrypt(t.cfg.appSecret, sa.totp_secret_enc);
  const w = Wallet.createRandom();
  const call = (url, payload) => t.app.inject({ method: 'POST', url, headers: { cookie }, payload });
  const ch = (await call('/api/admin/treasury/challenge', { address: w.address })).json();
  const r = await call('/api/admin/treasury/change', { nonce: ch.nonce, signature: await w.signMessage(ch.message), totpCode: totpNow(secret) });
  const before = (await currentTreasury(t.db)).address;
  assert.equal((await call(`/api/admin/treasury/${r.json().id}/cancel`)).statusCode, 200);
  await t.db.query('UPDATE treasury_changes SET effective_at = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE id = ?', [r.json().id]);
  assert.equal((await currentTreasury(t.db)).address, before);
});

test('admins (non-super) cannot touch the treasury', async () => {
  const id = await makeUser(t, { email: 'mid@x.com', username: 'midadmin' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE id = ?", [id]);
  const { cookie } = await login(t, 'mid@x.com');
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

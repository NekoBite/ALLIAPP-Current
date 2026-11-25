import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { buyMembership, buyExtraRuns } from '../src/services/purchase.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const cyclesOf = async (id) => (await t.db.query('SELECT run_cycles FROM users WHERE id = ?', [id]))[0][0].run_cycles;

test('migrated defaults: a membership adds the run cycles of the tier it gives (Silver, 30), extra runs 0.8333333 USDT up to 30 a month', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.extraRunPrice, '0.8333333');
  assert.equal(config.extraRunMaxPerMonth, 30);
  assert.equal(config.extraRunCommission, true);
  assert.deepEqual(Object.fromEntries(Object.entries(config.shoeTiers).map(([k, v]) => [k, v.runsPerRenewal])), { leather: 1, silver: 30, gold: 30 });

  const u = await makeUser(t, { email: 'm30@x.com', username: 'm30', balance: '50' });
  await buyMembership(t.db, { userId: u });
  assert.equal(await cyclesOf(u), 30, 'a new member gets 30 with the membership');
  await t.db.query("UPDATE users SET shoe_tier = 'gold' WHERE id = ?", [u]);
  const renewal = await buyMembership(t.db, { userId: u });
  assert.equal(renewal.runCyclesAdded, 30);
  assert.equal(await cyclesOf(u), 60);
});

test('extra runs: priced per run, added to run cycles, need an active membership, capped per month', async () => {
  await patch({ extraRunMaxPerMonth: 50, commissionLevels: [{ type: 'percent', value: '20' }, { type: 'fixed', value: '2' }] });
  const s2 = await makeUser(t, { email: 'xs2@x.com', username: 'xs2', activeDays: 30 });
  const s1 = await makeUser(t, { email: 'xs1@x.com', username: 'xs1', sponsorId: s2, activeDays: 30 });
  const u = await makeUser(t, { email: 'xb@x.com', username: 'xb', sponsorId: s1, balance: '100' });

  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 3 }), /active membership/);
  await t.db.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() + INTERVAL 30 DAY WHERE id = ?', [u]);

  const r = await buyExtraRuns(t.db, { userId: u, quantity: 30 });
  assert.equal(r.price, '24.999999');
  assert.equal(await cyclesOf(u), 30);
  assert.equal(await balance(t, u), '75.000001000000000000');
  // Percent level pays (20% of 24.999999); the fixed 2 USDT level is skipped on extra runs.
  assert.deepEqual(r.commissions.map((c) => [c.generation, c.amount]), [[1, '4.9999998']]);
  assert.equal(await balance(t, s2), '0.000000000000000000');

  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 21 }), /up to 50 .* \(20 left this month\)/);
  await buyExtraRuns(t.db, { userId: u, quantity: 20 });
  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 1 }), /0 left/);
  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 0 }), /whole number/);
  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 1.5 }), /whole number/);
});

test('extra runs: off when price is 0; commission can be switched off; balance must cover it', async () => {
  const u = await makeUser(t, { email: 'xo@x.com', username: 'xo', balance: '1', activeDays: 30 });
  await patch({ extraRunPrice: '0' });
  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 1 }), /not on sale/);
  await patch({ extraRunPrice: '0.8333333', extraRunCommission: false });
  await assert.rejects(buyExtraRuns(t.db, { userId: u, quantity: 2 }), (e) => e.statusCode === 402);
  const s = await makeUser(t, { email: 'xo-s@x.com', username: 'xo_s', activeDays: 30 });
  const v = await makeUser(t, { email: 'xo-b@x.com', username: 'xo_b', sponsorId: s, balance: '5', activeDays: 30 });
  const r = await buyExtraRuns(t.db, { userId: v, quantity: 1 });
  assert.deepEqual(r.commissions, []);
  await patch({ extraRunCommission: true });
});

test('member API: buy extra runs with an idempotency key; /me shows the monthly allowance', async () => {
  const u = await makeUser(t, { email: 'xapi@x.com', username: 'xapi', balance: '10', activeDays: 30 });
  const { cookie } = await login(t, 'xapi@x.com');
  const buy = () => t.app.inject({ method: 'POST', url: '/api/me/extra-runs', headers: { cookie, 'idempotency-key': 'k-1' }, payload: { quantity: 6 } });
  assert.equal((await buy()).statusCode, 200);
  assert.equal((await buy()).json().duplicate, true);
  assert.equal(await cyclesOf(u), 6);
  const me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.deepEqual(me.extraRuns, { price: '0.8333333', onSale: true, maxPerMonth: 50, boughtThisMonth: 6 });
});

test('dashboard revenue includes memberships, extra runs and withdrawal fees', async () => {
  // Fresh period numbers: compare before/after one membership + one extra-run purchase + one fee.
  await makeUser(t, { email: 'dash@x.com', username: 'dashboss' });
  const { cookie } = await staffLogin(t, 'dash@x.com', { role: 'superadmin' });
  const get = async () => (await t.app.inject({ method: 'GET', url: '/api/admin/dashboard', headers: { cookie } })).json().period;
  const before = await get();

  const u = await makeUser(t, { email: 'rev@x.com', username: 'rev', balance: '50' });
  await buyMembership(t.db, { userId: u });
  await buyExtraRuns(t.db, { userId: u, quantity: 12 });
  await t.db.query(
    `INSERT INTO withdrawals (user_id, to_address, amount, fee, net_amount, status, config_version_id, sent_at)
     VALUES (?, '0x8ba1f109551bD432803012645Ac136ddd64DBA72', 10, 0.5, 9.5, 'sent', 1, UTC_TIMESTAMP())`, [u],
  );
  const after = await get();
  const d = (k) => Number(after[k]) - Number(before[k]);
  assert.equal(d('membershipRevenue'), 25);
  assert.ok(Math.abs(d('extraRunRevenue') - 9.9999996) < 1e-9);
  assert.equal(d('extraRunsSold'), 12);
  assert.equal(d('withdrawalFees'), 0.5);
  assert.ok(Math.abs(d('revenue') - (25 + 9.9999996 + 0.5)) < 1e-9, 'revenue counts all three sources');
  assert.ok(Math.abs(Number(after.net) - (Number(after.revenue) - Number(after.commissions))) < 1e-9);
});

test('ledger still matches balances', async () => {
  const [rows] = await t.db.query(
    `SELECT b.user_id FROM balances b LEFT JOIN (SELECT user_id, SUM(amount) s FROM ledger_entries GROUP BY user_id) l
       ON l.user_id = b.user_id WHERE b.available <> COALESCE(l.s, 0)`,
  );
  assert.deepEqual(rows, []);
});

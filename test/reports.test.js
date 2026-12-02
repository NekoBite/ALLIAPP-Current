import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, staffLogin } from './helpers.js';
import { currentSettings, saveSettings, SETTING_DEFAULTS } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import { stakeAlli, addToWhitelist } from '../src/services/garden.js';
import { membersByTier, runReport, gardenReport, financeReport } from '../src/services/reports.js';
import { toUnits } from '../src/lib/money.js';

let t;
let n = 0;
const user = (opts = {}) => makeUser(t, { email: `r${++n}@x.com`, username: `r_user${n}`, ...opts });
async function giveAlli(id, amount) {
  await t.db.query('UPDATE users SET alli_balance = alli_balance + ? WHERE id = ?', [amount, id]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after) SELECT id, 'deposit', ?, alli_balance FROM users WHERE id = ?", [amount, id]);
}

before(async () => {
  t = await setup();
  const { config } = await currentSettings(t.db);
  const pools = structuredClone(SETTING_DEFAULTS.gardenPools);
  for (const k of Object.keys(pools)) pools[k].active = true;
  await saveSettings(t.db, { actorId: null, config: { ...config, gardenEnabled: true, gardenPools: pools, goldDirectReferrals: 2, membershipPrice: '25', commissionLevels: [] } });
});
after(async () => { await t.close(); });

test('members by shoe tier: counts, and the ALLI each tier holds in the app and has staked', async () => {
  const gold = await user({ activeDays: 30 });
  await user({ activeDays: 30, sponsorId: gold }); await user({ activeDays: 30, sponsorId: gold }); // two Silver directs make Gold
  const leather = await user();
  await giveAlli(leather, '500');
  await giveAlli(gold, '3000000');
  await addToWhitelist(t.ctx, { id: gold }, { pool: 'members', userId: gold });
  await stakeAlli(t.ctx, gold, { pool: 'members', seeds: 2, idempotencyKey: 'g1' });
  await t.db.query("UPDATE users SET shoe_tier = 'silver' WHERE id = ?", [leather]); // a stored tier is a floor
  const r = await membersByTier(t.db);
  const by = Object.fromEntries(r.tiers.map((x) => [x.tier, x]));
  assert.equal(by.gold.members, 1);
  assert.equal(by.gold.alliInApp, '1000000');
  assert.equal(by.gold.alliStaked, '2000000');
  assert.equal(by.gold.alliTotal, '3000000');
  assert.equal(by.silver.members, 3);
  assert.equal(by.silver.alliInApp, '500');
  assert.equal(r.total.members, 4);
});

test('the members list shows the tier, filters on it and sorts by it', async () => {
  const email = `boss${++n}@x.com`;
  await makeUser(t, { email });
  const { cookie } = await staffLogin(t, email);
  const get = async (q) => (await t.app.inject({ method: 'GET', url: `/api/admin/members?${q}`, headers: { cookie } })).json();
  const all = await get('sort=tier_desc');
  assert.equal(all.rows[0].tier, 'gold');
  assert.equal(all.rows[0].alli_staked !== undefined, true);
  const gold = await get('tier=gold');
  assert.equal(gold.total, 1);
  assert.equal((await get('tier=silver')).total, 3);
  for (const sort of ['email_asc', 'username_desc', 'status_desc', 'tier_asc', 'expires_desc', 'runs_desc', 'directs_desc', 'usdt_desc', 'alli_asc', 'staked_desc', 'alli_total_desc', 'registered_asc', 'oldest']) {
    const r = await get(`sort=${sort}`);
    assert.equal(r.total, r.rows.length, `sort ${sort} lists every member`);
  }
  const byStake = await get('sort=staked_desc');
  assert.equal(byStake.rows[0].tier, 'gold', 'the one staker comes first');
  const byEmail = (await get('sort=email_asc')).rows.map((r) => r.email);
  assert.deepEqual(byEmail, [...byEmail].sort());
  const tiers = (await t.app.inject({ method: 'GET', url: '/api/admin/members/tiers', headers: { cookie } })).json();
  assert.equal(tiers.tiers.length, 3);
});

test('the RUN, Garden and finance reports add up', async () => {
  const buyer = await user({ balance: '100' });
  await buyMembership(t.db, { userId: buyer, idempotencyKey: 'm1' });
  const run = await runReport(t.db);
  assert.ok(run.today.memberships >= 1);
  assert.equal(toUnits(run.today.membershipRevenue) >= toUnits('25'), true);
  assert.equal(run.series.length, 30);
  const garden = await gardenReport(t.db);
  const members = garden.pools.find((p) => p.pool === 'members');
  assert.equal(members.seedsStaked, 2);
  assert.equal(members.whitelist, 1);
  assert.equal(garden.unlocking.later, '2000000');
  assert.equal(garden.allocations.buyback.total, '5');
  const fin = await financeReport(t.db);
  // No wallet read yet: nothing held, so every USDT and ALLI owed is short.
  assert.equal(fin.usdt.coverage.short, true);
  assert.equal(fin.usdt.owed.total, fin.usdt.coverage.shortBy);
  assert.equal(fin.alli.owed.gardenLater, '2000000');
  assert.equal(toUnits(fin.alli.owed.totalWithGarden), toUnits(fin.alli.owed.totalNow) + toUnits('2000000'));
  await t.db.query(
    "INSERT INTO worker_state (name, value) VALUES ('wallets', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    [JSON.stringify({ hot: { address: '0x1', bnb: '1', usdt: '1000000', alli: '999999999' }, treasury: null, at: new Date().toISOString() })],
  );
  const covered = await financeReport(t.db);
  assert.equal(covered.usdt.coverage.short, false);
  assert.equal(covered.alli.coverageWithGarden.short, false);
});

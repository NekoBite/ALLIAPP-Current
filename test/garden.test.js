import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin, balance } from './helpers.js';
import { currentSettings, saveSettings, SETTING_DEFAULTS } from '../src/services/settings.js';
import { buyMembership, buyExtraRuns } from '../src/services/purchase.js';
import {
  addToWhitelist, removeFromWhitelist, listWhitelist, dividendReport, stakeAlli, buyUsdtSeeds, plantForMember, approvePlant, rejectPlant, correctTrees, adminTrees, unstake, pickUp, morningDew, gardenView, adminPools, dryRun,
} from '../src/services/garden.js';
import { previewBuyback, noticeBuyback, refundBuyback, cancelBuyback, listBuybacks } from '../src/services/gardenBuyback.js';
import { financeReport, gardenReport } from '../src/services/reports.js';
import { toUnits } from '../src/lib/money.js';
import { withTx } from '../src/db.js';

let t;
let n = 0;
const DAY = 86_400_000;
const later = (days) => new Date(Date.now() + days * DAY);
const key = () => `k${Date.now()}-${++n}`;
const M = 1_000_000n * 10n ** 18n; // one seed: 1,000,000 ALLI, in base units

async function settings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}
const pools = (over = {}) => {
  const p = structuredClone(SETTING_DEFAULTS.gardenPools);
  for (const k of Object.keys(p)) p[k].active = true;
  for (const [k, v] of Object.entries(over)) Object.assign(p[k], v);
  return p;
};
const user = (opts = {}) => makeUser(t, { email: `g${++n}@x.com`, username: `g_user${n}`, balance: '1000', activeDays: 30, ...opts });
const whitelist = (id, pool = 'members') => addToWhitelist(t.ctx, { id: staffA }, { pool, userId: id });
const usdt = async (id) => toUnits(await balance(t, id));
const alli = async (id) => toUnits((await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance);
const count = async (table, where = '1=1') => Number((await t.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0][0].n);
async function giveAlli(id, seeds) {
  await withTx(t.db, async (conn) => {
    const after = (await alli(id)) + M * BigInt(seeds);
    const s = (after / 10n ** 18n).toString();
    await conn.query('UPDATE users SET alli_balance = ? WHERE id = ?', [s, id]);
    await conn.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, 'deposit', ?, ?)", [id, (M * BigInt(seeds) / 10n ** 18n).toString(), s]);
  });
}
const sale = (buyer) => buyMembership(t.db, { userId: buyer, idempotencyKey: key() });
const stake = (id, pool, seeds) => stakeAlli(t.ctx, id, { pool, seeds, idempotencyKey: key() });

let staffA; let staffB;
before(async () => {
  t = await setup();
  staffA = await user({ balance: '0' });
  staffB = await user({ balance: '0' });
});
after(async () => { await t.close(); });
beforeEach(async () => {
  for (const tbl of ['garden_buyback_stakes', 'garden_buybacks', 'garden_whitelist', 'garden_commissions', 'garden_unstakes', 'garden_sales', 'garden_picks', 'garden_inflows', 'garden_allocations', 'garden_activity_plays', 'garden_stakes']) await t.db.query(`DELETE FROM ${tbl}`);
  await t.db.query("DELETE FROM notifications WHERE kind = 'garden'");
  await t.db.query('UPDATE garden_pools SET seeds_staked = 0, rain_total = 0, paid_total = 0, kept_total = 0');
  await settings({
    membershipPrice: '25', commissionLevels: [], requireActiveMembership: true, alliPriceUsdt: '0.0001',
    gardenEnabled: true, gardenPools: pools(), gardenBuybackPct: '20', gardenTeamPct: '6', gardenLockMonths: 3, gardenPlantApproval: true,
    gardenCommission: { levels: [], requireActiveMembership: true, onStaffPlantings: false },
  });
});

/** Balances equal the ledger; every pool's money is either paid to stakers or kept by the platform. */
async function assertBooksBalance() {
  const [rows] = await t.db.query(
    `SELECT u.id FROM users u JOIN balances b ON b.user_id = u.id LEFT JOIN ledger_entries le ON le.user_id = u.id
      GROUP BY u.id, b.available HAVING COALESCE(SUM(le.amount), 0) <> b.available`,
  );
  assert.deepEqual(rows, [], 'balances must equal the ledger sum');
  const [alliRows] = await t.db.query(
    `SELECT u.id FROM users u LEFT JOIN alli_entries e ON e.user_id = u.id GROUP BY u.id, u.alli_balance HAVING COALESCE(SUM(e.amount), 0) <> u.alli_balance`,
  );
  assert.deepEqual(alliRows, [], 'ALLI balances must equal their history');
  const [p] = await t.db.query('SELECT pool, rain_total, paid_total, kept_total, seeds_staked FROM garden_pools');
  for (const r of p) {
    assert.equal(toUnits(r.rain_total), toUnits(r.paid_total) + toUnits(r.kept_total), `${r.pool}: paid + kept = pool money`);
    const [[s]] = await t.db.query("SELECT COALESCE(SUM(trees), 0) AS n FROM garden_stakes WHERE tree = ? AND status = 'active'", [r.pool]);
    assert.equal(Number(r.seeds_staked), Number(s.n), `${r.pool}: seeds staked match the stakes`);
  }
}

test('a 25 USD sale pays 1, 1, 1 and 3 USD to the pools, and records 5 USD buyback and 1.50 USD team', async () => {
  const a = await user({ activeDays: 30 }); await giveAlli(a, 2000); await whitelist(a);
  for (const pool of ['members', 'public']) await stake(a, pool, 1000); // fill both pools completely
  await sale(await user());
  const [rows] = await t.db.query('SELECT pool, rain, paid, kept FROM garden_inflows ORDER BY pool');
  const by = Object.fromEntries(rows.map((r) => [r.pool, [toUnits(r.rain), toUnits(r.paid), toUnits(r.kept)]]));
  assert.deepEqual(by.members, [toUnits('1'), toUnits('1'), 0n]);
  assert.deepEqual(by.public, [toUnits('1'), toUnits('1'), 0n]);
  assert.deepEqual(by.investors, [toUnits('1'), 0n, toUnits('1')]); // nobody staked: all of it stays with the platform
  assert.deepEqual(by.owner, [toUnits('3'), 0n, toUnits('3')]);
  assert.equal(by.usdt, undefined); // 0 % of a sale: nothing booked
  const [alloc] = await t.db.query('SELECT bucket, amount FROM garden_allocations ORDER BY bucket');
  assert.deepEqual(alloc.map((r) => [r.bucket, toUnits(r.amount)]), [['buyback', toUnits('5')], ['team', toUnits('1.5')]]);
  await assertBooksBalance();
});

test('a share is seeds ÷ the pool size: 10,000,000 ALLI of 1,000,000,000 is 1 %, so 0.01 USD of each 1 USD, straight into the wallet', async () => {
  const a = await user({ activeDays: 30, balance: '0' }); await giveAlli(a, 10); await whitelist(a);
  await stake(a, 'members', 10);
  assert.equal(await alli(a), 0n);
  await sale(await user());
  await sale(await user());
  assert.equal(await usdt(a), toUnits('0.02'));
  const [[p]] = await t.db.query("SELECT paid_total, kept_total FROM garden_pools WHERE pool = 'members'");
  assert.equal(toUnits(p.paid_total), toUnits('0.02'));
  assert.equal(toUnits(p.kept_total), toUnits('1.98')); // the 99 % nobody staked stays with the platform
  await assertBooksBalance();
});

test('pool 1 is for its whitelist (the client\'s OTC stakers); pool 2 needs an active ALLI RUN membership; staff pools are not for members', async () => {
  const runMember = await user({ activeDays: 30 }); await giveAlli(runMember, 5);
  const lapsed = await user({ activeDays: null }); await giveAlli(lapsed, 5);
  await assert.rejects(() => stake(runMember, 'members', 1), /whitelist/);
  await whitelist(runMember);
  await stake(runMember, 'members', 1);
  await assert.rejects(() => stake(lapsed, 'public', 1), /active membership/);
  await stake(runMember, 'public', 1);
  await assert.rejects(() => stake(runMember, 'owner', 1), /given by the ALLI team/);
  await assert.rejects(() => stake(runMember, 'public', 10), /You need/);
  await removeFromWhitelist(t.ctx, { id: staffA }, { pool: 'members', userId: runMember });
  await assert.rejects(() => stake(runMember, 'members', 1), /whitelist/);
  assert.equal((await gardenView(t.db, runMember)).pools.find((p) => p.pool === 'members').mySeeds, 1, 'seeds already held stay');
  await settings({ gardenPools: pools({ public: { active: false } }) });
  await assert.rejects(() => stake(runMember, 'public', 1), /not open/);
});

test('staff can switch each pool\'s rules: a whitelist on pool 2 as well, or members staking the investors\' pool', async () => {
  const a = await user(); await giveAlli(a, 2);
  await settings({ gardenPools: pools({ public: { whitelistOnly: true }, investors: { memberStaking: true } }) });
  await assert.rejects(() => stake(a, 'public', 1), /whitelist/);
  await whitelist(a, 'public');
  await stake(a, 'public', 1);
  await stake(a, 'investors', 1);
  const v = await gardenView(t.db, a);
  assert.deepEqual(['members', 'public', 'investors', 'owner'].map((k) => v.pools.find((p) => p.pool === k).access), ['whitelist', 'whitelist', 'anyone', 'staff']);
  assert.equal((await listWhitelist(t.db, { pool: 'public' }))[0].seeds, 1);
});

test('staff give seeds in any pool, whitelisted or not, nothing taken from the member, after a second approval', async () => {
  const otc = await user({ activeDays: null, balance: '0' });
  const p = await plantForMember(t.ctx, { id: staffA }, { pool: 'members', userId: otc, seeds: 50, otcRef: 'OTC-9', reason: 'OTC deal' });
  await approvePlant(t.ctx, { id: staffB }, p.id);
  const q = await plantForMember(t.ctx, { id: staffA }, { pool: 'usdt', userId: otc, seeds: 2, otcRef: 'GIFT', reason: 'promotion' });
  await approvePlant(t.ctx, { id: staffB }, q.id);
  assert.equal(await alli(otc), 0n);
  assert.equal(await usdt(otc), 0n);
  const v = await gardenView(t.db, otc);
  assert.equal(v.pools.find((x) => x.pool === 'members').mySeeds, 50);
  assert.equal(v.groves.find((g) => g.pool === 'usdt').alliReturned, '2000000'); // 200 USDT at 0.0001
  await sale(await user());
  assert.equal(await usdt(otc), toUnits('0.05')); // 50 of 1,000 seeds in pool 1
  const id = v.groves.find((g) => g.pool === 'members').id;
  await unstake(t.ctx, otc, id, { idempotencyKey: key(), now: later(95) });
  assert.equal(await alli(otc), 50n * M);
  await assertBooksBalance();
});

test('a full pool refuses more seeds until someone takes ALLI out, and the room opens for anyone', async () => {
  await settings({ gardenPools: pools({ public: { capSeeds: 3 } }) });
  const a = await user(); const b = await user();
  await giveAlli(a, 3); await giveAlli(b, 1);
  await stake(a, 'public', 3);
  await assert.rejects(() => stake(b, 'public', 1), /full/);
  const id = (await gardenView(t.db, a)).groves[0].id;
  await unstake(t.ctx, a, id, { seeds: 1, idempotencyKey: key(), now: later(100) });
  await stake(b, 'public', 1);
  await assertBooksBalance();
});

test('ALLI is locked for 3 months; then part can come out, the share falls with it, and the rest keeps earning', async () => {
  const a = await user({ balance: '0' }); await giveAlli(a, 10);
  await stake(a, 'public', 10);
  const id = (await gardenView(t.db, a)).groves[0].id;
  await assert.rejects(() => unstake(t.ctx, a, id, { seeds: 4, idempotencyKey: key(), now: later(80) }), /locked until/);
  const k = key();
  const out = await unstake(t.ctx, a, id, { seeds: 4, idempotencyKey: k, now: later(95) });
  assert.equal(out.alliReturned, '4000000');
  assert.equal(out.seedsLeft, 6);
  assert.equal((await unstake(t.ctx, a, id, { seeds: 4, idempotencyKey: k, now: later(95) })).repeated, true);
  assert.equal(await alli(a), 4n * M);
  await sale(await user());
  assert.equal(await usdt(a), toUnits('0.006')); // 6 seeds of 1,000: 0.6 % of 1 USD
  await unstake(t.ctx, a, id, { idempotencyKey: key(), now: later(95) }); // the rest
  assert.equal(await alli(a), 10n * M);
  assert.equal((await gardenView(t.db, a)).groves[0].status, 'sold');
  await assertBooksBalance();
});

test('picking up shows what was already paid, moves no money, and the member hears once that fruit is ready', async () => {
  const a = await user({ balance: '0' }); await giveAlli(a, 20);
  await stake(a, 'public', 20);
  await sale(await user()); await sale(await user()); await sale(await user());
  assert.equal(await count('notifications', `user_id = ${a} AND kind = 'garden' AND title = 'Your fruit is ready'`), 1);
  const view = await gardenView(t.db, a);
  assert.equal(view.groves[0].fruit, 3);
  assert.ok(!JSON.stringify(view.groves).includes('0.06'), 'the waiting amount is shown only when it is picked up');
  const before = await usdt(a);
  const r = await pickUp(t.ctx, a);
  assert.equal(r.amount, '0.06');
  assert.equal(r.sales, 3);
  assert.equal(await usdt(a), before, 'picking up moves no money: it was paid at each sale');
  await assert.rejects(() => pickUp(t.ctx, a), /No fruit/);
  await sale(await user());
  assert.equal(await count('notifications', `user_id = ${a} AND kind = 'garden' AND title = 'Your fruit is ready'`), 2);
});

test('nothing is paid while the Garden is switched off, and taking ALLI out still works', async () => {
  const a = await user({ balance: '0' }); await giveAlli(a, 10);
  await stake(a, 'public', 10);
  await settings({ gardenEnabled: false });
  await sale(await user());
  assert.equal(await usdt(a), 0n);
  assert.equal(await count('garden_inflows'), 0);
  const id = (await gardenView(t.db, a)).groves[0].id;
  await unstake(t.ctx, a, id, { idempotencyKey: key(), now: later(95) });
  assert.equal(await alli(a), 10n * M);
});

test('the pools never take more than a sale has left after its commission', async () => {
  await settings({ commissionLevels: [{ type: 'percent', value: '80' }], gardenPools: pools({ owner: { pctOfSale: '12' } }) });
  const sponsor = await user({ activeDays: 30 });
  const r = await (async () => { const b = await user({ sponsorId: sponsor }); return sale(b); })();
  assert.ok(r.purchaseId);
  const [[s]] = await t.db.query('SELECT COALESCE(SUM(rain), 0) AS pools FROM garden_inflows');
  const [[a]] = await t.db.query('SELECT COALESCE(SUM(amount), 0) AS rest FROM garden_allocations');
  assert.ok(toUnits(s.pools) + toUnits(a.rest) <= toUnits('5'), 'commission 20 of 25: at most 5 USD left for the Garden');
  await assertBooksBalance();
});

test('extra-run purchases pay the pools by the same percentages', async () => {
  await settings({ extraRunPrice: '1' });
  const a = await user({ balance: '0' }); await giveAlli(a, 100);
  await stake(a, 'public', 100);
  const b = await user({ activeDays: 30 });
  await buyExtraRuns(t.db, { userId: b, quantity: 10, idempotencyKey: key() }); // 10 USD: 4 % = 0.40 to the public pool
  assert.equal(await usdt(a), toUnits('0.04')); // 10 % of it
});

test('staff plant the investors\' and owner\'s pools, a second staff member approves, and only then do they earn', async () => {
  const inv = await user({ balance: '0' }); const owner = await user({ balance: '0' });
  const p = await plantForMember(t.ctx, { id: staffA }, { pool: 'investors', userId: inv, seeds: 500, otcRef: 'OTC-1', reason: 'deal' });
  await assert.rejects(() => approvePlant(t.ctx, { id: staffA }, p.id), /second staff member/);
  await sale(await user());
  assert.equal(await usdt(inv), 0n);
  await approvePlant(t.ctx, { id: staffB }, p.id);
  const q = await plantForMember(t.ctx, { id: staffA }, { pool: 'owner', userId: owner, seeds: 1000, otcRef: 'OWN', reason: 'owner' });
  await approvePlant(t.ctx, { id: staffB }, q.id);
  await sale(await user());
  assert.equal(await usdt(inv), toUnits('0.5')); // half the investors' pool
  assert.equal(await usdt(owner), toUnits('3')); // the whole owner's pool
  const r = await plantForMember(t.ctx, { id: staffA }, { pool: 'owner', userId: owner, seeds: 1, otcRef: 'X', reason: 'too many' });
  await assert.rejects(() => approvePlant(t.ctx, { id: staffB }, r.id), /room for 0/);
  await rejectPlant(t.ctx, { id: staffB }, r.id, { reason: 'full' });
  await assert.rejects(() => plantForMember(t.ctx, { id: staffA }, { pool: 'nowhere', userId: owner, seeds: 1, otcRef: 'X', reason: 'x' }), /Choose a pool/);
  await assertBooksBalance();
});

test('the USDT tree is off until staff switch it on; then seeds cost USDT, pay commission, and come out as ALLI fixed on the day', async () => {
  await settings({ gardenPools: pools({ usdt: { active: false } }) });
  const a = await user({ balance: '500' });
  await assert.rejects(() => buyUsdtSeeds(t.ctx, a, { seeds: 1, idempotencyKey: key() }), /not open/);
  const sponsor = await user({ activeDays: 30, balance: '0' });
  const b = await user({ balance: '500', sponsorId: sponsor });
  assert.equal((await gardenView(t.db, b)).usdtBalance, '500', 'the stake screen shows the in-app USDT a seed is paid from');
  assert.equal((await gardenView(t.db, b)).rewardDecimals, 6, 'the app is told how many decimals to show');
  await settings({ gardenPools: pools({ usdt: { pctOfSale: '2' } }), gardenCommission: { levels: [{ type: 'percent', value: '10' }], requireActiveMembership: true, onStaffPlantings: false } });
  const k = key();
  const r = await buyUsdtSeeds(t.ctx, b, { seeds: 2, idempotencyKey: k });
  assert.equal((await buyUsdtSeeds(t.ctx, b, { seeds: 2, idempotencyKey: k })).repeated, true);
  assert.equal(r.usdtPaid, '200');
  assert.equal(r.alliReturnedOnSale, '2000000'); // 200 USDT at 0.0001 USDT per ALLI
  assert.equal(await usdt(b), toUnits('300'));
  assert.equal((await gardenView(t.db, b)).usdtBalance, '300');
  assert.equal(await usdt(sponsor), toUnits('20'));
  await settings({ alliPriceUsdt: '0.001' });
  const id = (await gardenView(t.db, b)).groves[0].id;
  const out = await unstake(t.ctx, b, id, { idempotencyKey: key(), now: later(95) });
  assert.equal(out.alliReturned, '2000000', 'the ALLI was fixed on planting day');
  await assertBooksBalance();
});

test('staff can sell any pool\'s seeds for USDT: members pay USDT, the pool\'s own rules still hold, and it comes out as ALLI', async () => {
  const sponsor = await user({ balance: '0' });
  const b = await user({ balance: '500', sponsorId: sponsor });
  await giveAlli(b, 3);
  await stake(b, 'public', 1); // bought with ALLI, before the switch
  await settings({
    gardenPools: pools({ public: { seedCurrency: 'USDT', seedSize: '50' } }),
    gardenCommission: { levels: [{ type: 'percent', value: '10' }], requireActiveMembership: true, onStaffPlantings: false },
  });
  const p = (await gardenView(t.db, b)).pools.find((x) => x.pool === 'public');
  assert.deepEqual([p.currency, p.seedSize, p.open, p.mySeeds], ['USDT', '50', true, 1]);
  await assert.rejects(() => stake(b, 'public', 1), /now bought with USDT/, 'a screen from before the switch does not take ALLI');
  const lapsed = await user({ balance: '500', activeDays: -1 });
  await assert.rejects(() => buyUsdtSeeds(t.ctx, lapsed, { pool: 'public', seeds: 1, idempotencyKey: key() }), /active membership/);

  const k = key();
  const r = await buyUsdtSeeds(t.ctx, b, { pool: 'public', seeds: 2, idempotencyKey: k });
  assert.deepEqual([r.pool, r.usdtPaid, r.alliReturnedOnSale], ['public', '100', '1000000']); // 100 USDT at 0.0001
  assert.equal((await buyUsdtSeeds(t.ctx, b, { pool: 'public', seeds: 2, idempotencyKey: k })).repeated, true);
  assert.equal(await usdt(b), toUnits('400'));
  assert.equal(await alli(b), 2n * M, 'no ALLI is taken');
  assert.equal(await usdt(sponsor), toUnits('10'), 'referral commission is paid in USDT, as for the USDT tree');

  const v = await gardenView(t.db, b);
  assert.equal(v.pools.find((x) => x.pool === 'public').mySeeds, 3);
  assert.deepEqual([v.portfolio.alliStaked, v.portfolio.usdtTreeAlli], ['1000000', '1000000'], 'the seed bought with ALLI is unchanged');
  for (const g of v.groves) assert.equal((await unstake(t.ctx, b, g.id, { idempotencyKey: key(), now: later(95) })).alliReturned, '1000000');
  assert.equal(await alli(b), 4n * M);
  await assertBooksBalance();

  await settings({ alliPriceUsdt: '0' });
  assert.equal((await gardenView(t.db, b)).pools.find((x) => x.pool === 'public').open, false, 'closed without an ALLI price');
});

test('the Cherry tree can sell seeds for ALLI instead', async () => {
  await settings({ gardenPools: pools({ usdt: { seedCurrency: 'ALLI', seedSize: '1000000' } }) });
  const a = await user({ balance: '500' });
  await giveAlli(a, 2);
  await assert.rejects(() => buyUsdtSeeds(t.ctx, a, { seeds: 1, idempotencyKey: key() }), /now bought with ALLI/);
  assert.equal((await stake(a, 'usdt', 2)).alliStaked, '2000000');
  assert.equal(await usdt(a), toUnits('500'));
  const v = await gardenView(t.db, a);
  assert.deepEqual([v.portfolio.alliStaked, v.portfolio.usdtTreeAlli], ['2000000', '0']);
  await assertBooksBalance();
});

test('seeds staff give follow the pool\'s currency, and pay their commission in ALLI whichever it is', async () => {
  await settings({
    gardenPools: pools({ investors: { seedCurrency: 'USDT', seedSize: '50' } }),
    gardenCommission: { levels: [{ type: 'percent', value: '10' }], requireActiveMembership: true, onStaffPlantings: true },
  });
  const sponsor = await user({ balance: '0' });
  const m = await user({ balance: '0', sponsorId: sponsor });
  for (const pool of ['investors', 'usdt']) {
    const q = await plantForMember(t.ctx, { id: staffA }, { pool, userId: m, seeds: 2, otcRef: 'OTC', reason: 'deal' });
    await approvePlant(t.ctx, { id: staffB }, q.id);
  }
  const v = await gardenView(t.db, m);
  assert.equal(v.groves.find((g) => g.pool === 'investors').alliReturned, '1000000'); // 2 × 50 USDT at 0.0001
  assert.equal(v.groves.find((g) => g.pool === 'usdt').alliReturned, '2000000');
  assert.deepEqual([v.portfolio.alliStaked, v.portfolio.usdtTreeAlli], ['3000000', '0'], 'each seed is counted once');
  assert.equal(await alli(sponsor), toUnits('300000'));
  assert.equal(await usdt(sponsor), 0n);
  await assertBooksBalance();
});

test('a seed can go in as one token and come out as another, at an amount staff fix: 50 USDT in, 500,000 ALLI out', async () => {
  await settings({ alliPriceUsdt: '0', gardenPools: pools({ public: { seedCurrency: 'USDT', seedSize: '50', returnCurrency: 'ALLI', returnSize: '500000' } }) });
  const a = await user({ balance: '500' });
  const p = (await gardenView(t.db, a)).pools.find((x) => x.pool === 'public');
  assert.deepEqual([p.open, p.currency, p.seedSize, p.returnCurrency, p.returnPerSeed], [true, 'USDT', '50', 'ALLI', '500000'], 'a fixed amount needs no ALLI price');
  const r = await buyUsdtSeeds(t.ctx, a, { pool: 'public', seeds: 3, terms: p.terms, idempotencyKey: key() });
  assert.deepEqual([r.usdtPaid, r.returned, r.returnCurrency], ['150', '1500000', 'ALLI']);
  // Later changes, to the terms or the price, touch new seeds only, and a screen showing the old terms is refused.
  await settings({ alliPriceUsdt: '1', gardenPools: pools({ public: { seedCurrency: 'USDT', seedSize: '50', returnCurrency: 'ALLI', returnSize: '10' } }) });
  await assert.rejects(() => buyUsdtSeeds(t.ctx, a, { pool: 'public', seeds: 1, terms: p.terms, idempotencyKey: key() }), /terms of this tree have just changed/);
  assert.equal(await usdt(a), toUnits('350'));
  const part = await unstake(t.ctx, a, r.stakeId, { seeds: 1, idempotencyKey: key(), now: later(95) });
  assert.deepEqual([part.returned, part.returnCurrency, part.seedsLeft], ['500000', 'ALLI', 2]);
  assert.equal((await unstake(t.ctx, a, r.stakeId, { idempotencyKey: key(), now: later(95) })).returned, '1000000');
  assert.equal(await alli(a), toUnits('1500000'));
  await assertBooksBalance();
});

test('seeds can come out as USDT: paid once into the USDT balance, in proportion, and reported as USDT owed', async () => {
  const usdtOut = { seedCurrency: 'USDT', seedSize: '50', returnCurrency: 'USDT', returnSize: '55.01' };
  await settings({ gardenPools: pools({ public: usdtOut, usdt: { seedCurrency: 'ALLI', seedSize: '1000000', returnCurrency: 'USDT' } }) });
  const a = await user({ balance: '500' });
  await giveAlli(a, 2);
  const r = await buyUsdtSeeds(t.ctx, a, { pool: 'public', seeds: 3, idempotencyKey: key() });
  await stake(a, 'usdt', 2); // ALLI in, blank amount: its worth in USDT today, 2,000,000 x 0.0001
  const v = await gardenView(t.db, a);
  assert.deepEqual([v.portfolio.alliStaked, v.portfolio.usdtTreeAlli, v.portfolio.usdtReturned], ['0', '0', '365.03']);
  assert.deepEqual(v.groves.map((g) => [g.returnCurrency, g.returned, g.alliReturned]), [['USDT', '200', null], ['USDT', '165.03', null]]);
  const fin = await financeReport(t.db);
  assert.equal(fin.usdt.owed.gardenLater, '365.03');
  assert.equal(toUnits(fin.usdt.owed.totalWithGarden) - toUnits(fin.usdt.owed.total), toUnits('365.03'));
  const due = await financeReport(t.db, { now: later(95) });
  assert.equal(due.usdt.owed.gardenUnlocked, '365.03');
  assert.equal((await gardenReport(t.db)).unlocking.usdt.later, '365.03');

  await assert.rejects(() => unstake(t.ctx, a, r.stakeId, { idempotencyKey: key() }), /locked until/);
  const k = key();
  const out = await unstake(t.ctx, a, r.stakeId, { seeds: 1, idempotencyKey: k, now: later(95) });
  assert.deepEqual([out.returned, out.returnCurrency, out.alliReturned, out.usdtBalance], ['55.01', 'USDT', '0', '405.01']);
  const again = await unstake(t.ctx, a, r.stakeId, { seeds: 1, idempotencyKey: k, now: later(95) });
  assert.deepEqual([again.repeated, again.returned, again.returnCurrency], [true, '55.01', 'USDT']);
  await unstake(t.ctx, a, r.stakeId, { idempotencyKey: key(), now: later(95) });
  assert.equal(await usdt(a), toUnits('515.03'));
  assert.equal(await alli(a), 0n);
  await assertBooksBalance();
});

test('seeds staff give return what the pool returns, unless the OTC deal says how much ALLI', async () => {
  await settings({ gardenPools: pools({ investors: { seedCurrency: 'USDT', seedSize: '50', returnCurrency: 'USDT', returnSize: '60' } }), gardenCommission: { levels: [{ type: 'percent', value: '10' }], requireActiveMembership: true, onStaffPlantings: true } });
  const sponsor = await user({ balance: '0' });
  const m = await user({ balance: '0', sponsorId: sponsor });
  for (const alliAmount of [null, '700000']) {
    const q = await plantForMember(t.ctx, { id: staffA }, { pool: 'investors', userId: m, seeds: 2, alliAmount, otcRef: 'OTC', reason: 'deal' });
    await approvePlant(t.ctx, { id: staffB }, q.id);
  }
  assert.deepEqual((await gardenView(t.db, m)).groves.map((g) => [g.returned, g.returnCurrency]), [['700000', 'ALLI'], ['120', 'USDT']]);
  assert.equal(await alli(sponsor), toUnits('70000'), 'ALLI commission on the ALLI deal only');
  await assertBooksBalance();
});

const NOTICE = { pool: 'usdt', title: 'Buy-back', body: 'You have {trees} and get {refund}.', reason: 'Community vote' };
const totals = ({ trees, usdt: u, alli: a }) => ({ trees, usdt: u, alli: a });

test('a buy-back: the notice pays nothing, the refund gives back what was paid once, and the trees are gone', async () => {
  const [a, b, given] = [await user(), await user({ balance: '100' }), await user()];
  const first = await buyUsdtSeeds(t.ctx, a, { seeds: 3, idempotencyKey: key() }); // 100 USDT each
  await settings({ gardenPools: pools({ usdt: { seedCurrency: 'USDT', seedSize: '50' } }) });
  await buyUsdtSeeds(t.ctx, a, { seeds: 2, idempotencyKey: key() }); // bought later at another price
  await buyUsdtSeeds(t.ctx, b, { seeds: 1, idempotencyKey: key() });
  const q = await plantForMember(t.ctx, { id: staffA }, { pool: 'usdt', userId: given, seeds: 4, otcRef: 'OTC', reason: 'deal' });
  await approvePlant(t.ctx, { id: staffB }, q.id);
  await sale(await user());
  const earned = await usdt(a);

  const p = await previewBuyback(t.db, { pool: 'usdt' });
  assert.deepEqual([p.total, p.staffGiven, p.open], [{ members: 2, trees: 6, usdt: '450', alli: '0' }, { trees: 4, members: 1 }, true]);
  for (const bad of [{ reason: ' ' }, { title: '' }, { body: '' }, { pool: 'plum' }, { userIds: [] }]) await assert.rejects(() => noticeBuyback(t.ctx, { id: staffA }, { ...NOTICE, ...bad }));
  const n1 = await noticeBuyback(t.ctx, { id: staffA }, NOTICE);
  assert.equal(await usdt(a), earned, 'telling members moves no money');
  const [[note]] = await t.db.query("SELECT body FROM notifications WHERE user_id = ? AND title = 'Buy-back'", [a]);
  assert.equal(note.body, 'You have 5 trees and get 400 USDT.');
  assert.equal(await count('notifications', `user_id = ${given} AND title = 'Buy-back'`), 0);
  await assert.rejects(() => noticeBuyback(t.ctx, { id: staffA }, NOTICE), /Nobody holds trees/, 'the same trees are not listed twice');

  // Bought after the notice: not part of it. Taken out after the notice: the confirmed figures no longer hold.
  await buyUsdtSeeds(t.ctx, b, { seeds: 1, idempotencyKey: key() });
  await unstake(t.ctx, a, first.stakeId, { seeds: 1, idempotencyKey: key(), now: later(95) });
  await assert.rejects(() => refundBuyback(t.ctx, { id: staffA }, n1.id, { expected: totals(n1) }), /amounts have changed/);
  await assert.rejects(() => refundBuyback(t.ctx, { id: staffA }, n1.id, {}), /amounts have changed/);
  assert.equal(await usdt(a), earned);
  const [waiting] = await listBuybacks(t.db);
  assert.deepEqual(totals(waiting.total), { trees: 5, usdt: '350', alli: '0' });

  const tries = await Promise.allSettled([1, 2].map(() => refundBuyback(t.ctx, { id: staffA }, n1.id, { expected: totals(waiting.total) })));
  assert.deepEqual(tries.map((x) => x.status).sort(), ['fulfilled', 'rejected'], 'a double click pays once');
  assert.equal(await usdt(a), earned + toUnits('300'));
  assert.equal(await usdt(b), toUnits('50'));
  assert.equal(await count('garden_stakes', `user_id = ${a} AND status = 'active'`), 0);
  assert.equal(await count('garden_stakes', `user_id = ${b} AND status = 'active'`), 1);
  await assert.rejects(() => unstake(t.ctx, a, first.stakeId, { idempotencyKey: key(), now: later(95) }), /not active/);
  await assert.rejects(() => cancelBuyback(t.ctx, { id: staffA }, n1.id), /already been refunded/);
  const [done] = await listBuybacks(t.db);
  assert.deepEqual([done.status, done.total.usdt, done.members.length], ['refunded', '350', 2]);
  await assertBooksBalance();
  await sale(await user());
  assert.equal(await usdt(a), earned + toUnits('300'), 'bought-back trees earn nothing more');
  await assertBooksBalance();
});

test('a buy-back of chosen members only, in ALLI, and one that is cancelled', async () => {
  const [a, b] = [await user(), await user()];
  for (const m of [a, b]) { await giveAlli(m, 5); await stake(m, 'public', 2); }
  const one = await noticeBuyback(t.ctx, { id: staffA }, { ...NOTICE, pool: 'public', userIds: [a] });
  assert.deepEqual(totals(one), { trees: 2, usdt: '0', alli: '2000000' });
  await t.db.query('UPDATE users SET suspended_at = NOW() WHERE id = ?', [a]); // still their money
  await refundBuyback(t.ctx, { id: staffA }, one.id, { expected: totals(one) });
  assert.equal(await alli(a), 5n * M);
  assert.equal(await alli(b), 3n * M);
  const two = await noticeBuyback(t.ctx, { id: staffA }, { ...NOTICE, pool: 'public' });
  await cancelBuyback(t.ctx, { id: staffA }, two.id);
  await assert.rejects(() => refundBuyback(t.ctx, { id: staffA }, two.id, { expected: totals(two) }), /was cancelled/);
  assert.equal(await count('garden_stakes', `user_id = ${b} AND status = 'active'`), 1);
  assert.equal((await previewBuyback(t.db, { pool: 'public' })).total.trees, 2, 'cancelled trees can be listed again');
  await assertBooksBalance();
});

test('buy-back routes need garden.buyback, and one staff member can do both steps', async () => {
  const m = await user();
  await buyUsdtSeeds(t.ctx, m, { seeds: 1, idempotencyKey: key() });
  const be = `bb${++n}@x.com`; const ve = `bv${n}@x.com`;
  await makeUser(t, { email: be }); await makeUser(t, { email: ve });
  const boss = await staffLogin(t, be, { permissions: ['garden.buyback'] });
  const viewer = await staffLogin(t, ve, { permissions: ['garden.view', 'garden.approve', 'garden.plant'] });
  const call = (who, method, url, payload) => t.app.inject({ method, url: `/api/admin/garden/buybacks${url}`, payload, headers: { cookie: who.cookie } });
  for (const [method, url] of [['GET', ''], ['GET', '/preview?pool=usdt'], ['POST', ''], ['POST', '/1/refund'], ['POST', '/1/cancel']]) assert.equal((await call(viewer, method, url)).statusCode, 403);
  const made = (await call(boss, 'POST', '', NOTICE)).json();
  const r = await call(boss, 'POST', `/${made.id}/refund`, { expected: totals(made) });
  assert.deepEqual([r.statusCode, r.json().status], [200, 'refunded']);
  assert.equal((await call(boss, 'GET', '')).json()[0].status, 'refunded');
});

const ORANGE = { seedCurrency: 'USDT', seedSize: '50', returnCurrency: 'ALLI', returnSize: '500000' };
const fix = (id, o) => correctTrees(t.ctx, { id: staffB }, id, { reason: 'mistake', ...o });
const stakeRow = async (id) => (await t.db.query('SELECT * FROM garden_stakes WHERE id = ?', [id]))[0][0];

test('correcting trees staff gave: fewer trees or a lower return, and no balance moves', async () => {
  await settings({ gardenPlantApproval: false, gardenPools: pools({ public: ORANGE }) });
  const m = await user();
  const { id } = await plantForMember(t.ctx, { id: staffA }, { pool: 'public', userId: m, seeds: 2, otcRef: 'X', reason: 'gift' }); // meant to be 1
  await sale(await user());
  const before = [await usdt(m), await alli(m)];
  for (const [bad, why] of [[{ seeds: 2 }, /Nothing to change/], [{ seeds: '' }, /how many/], [{ seeds: -1 }, /how many/], [{ seeds: 1.5 }, /how many/], [{ seeds: 1, reason: '' }, /reason/],
    [{ seeds: 1, perTree: '0' }, /more than 0/], [{ seeds: 1, perTree: 'x' }, /number/], [{ seeds: 1, expected: { seeds: 3, returned: '1000000' } }, /have changed/], [{ seeds: 1, expected: {} }, /have changed/]]) await assert.rejects(() => fix(id, bad), why);
  const plan = await fix(id, { seeds: 1, preview: true });
  assert.equal((await stakeRow(id)).trees, 2, 'a preview changes nothing');
  const now = { seeds: 2, returned: '1000000.000000000000000000' };
  const twice = await Promise.allSettled([fix(id, { seeds: 1, expected: now }), fix(id, { seeds: 1, expected: now })]);
  const done = twice.filter((r) => r.status === 'fulfilled');
  assert.equal(done.length, 1, 'a double click corrects once');
  assert.deepEqual(done[0].value, plan, 'what was previewed is what is done');
  assert.deepEqual([plan.before, plan.after, plan.refund], [{ seeds: 2, returned: '1000000' }, { seeds: 1, returned: '500000' }, '0']);
  await fix(id, { seeds: 1, perTree: '400,000' });
  await fix(id, { seeds: 0 });
  await assert.rejects(() => fix(id, { seeds: 0 }), /Only active/);
  assert.deepEqual([await usdt(m), await alli(m)], before);
  await assertBooksBalance();
});

test('correcting trees a member staked: an old tree becomes two of today\'s size, and its deposit stays whole', async () => {
  await settings({ gardenPlantApproval: false, gardenPools: pools() });
  const m = await user(); await giveAlli(m, 1);
  const { stakeId: id } = await stake(m, 'public', 1); // 1,000,000 ALLI
  await settings({ gardenPools: pools({ public: ORANGE }) });
  await sale(await user());
  const was = await stakeRow(id);
  const before = [await usdt(m), await alli(m)];
  assert.equal((await fix(id, { seeds: 2, perTree: '500000' })).refund, '0');
  const is = await stakeRow(id);
  assert.equal(is.trees, 2);
  for (const c of ['alli_paid', 'alli_returned_on_sale', 'earned_total', 'unpicked', 'status']) assert.equal(is[c], was[c], c);
  assert.deepEqual([is.planted_at, is.lock_until], [was.planted_at, was.lock_until]);
  assert.equal((await gardenView(t.db, m)).pools.find((p) => p.pool === 'public').mySeeds, 2);
  assert.deepEqual([await usdt(m), await alli(m)], before, 'no balance moves');
  await fix(id, { seeds: 3, perTree: '333333.333333333333333333' });
  assert.equal(toUnits((await stakeRow(id)).alli_returned_on_sale), M, 'a total that does not divide evenly stays whole');
  await fix(id, { seeds: 2, perTree: '500000' });
  // Lowering what comes back gives the member that part of their deposit now.
  assert.deepEqual([(await fix(id, { seeds: 1 })).refund, await alli(m)], ['500000', M / 2n]);
  await assertBooksBalance();
  assert.equal((await unstake(t.ctx, m, id, { idempotencyKey: key(), now: later(95) })).returned, '500000');
  assert.equal(await alli(m), M);
  await assertBooksBalance();
});

test('a split into another stake: staff can lower a stake without refunding, and a later refund does not pay it twice', async () => {
  await settings({ gardenPlantApproval: false, gardenPools: pools() });
  const m = await user(); await giveAlli(m, 1);
  const { stakeId: id } = await stake(m, 'public', 1); // 1,000,000 ALLI
  await settings({ gardenPools: pools({ public: ORANGE }) });
  await plantForMember(t.ctx, { id: staffA }, { pool: 'public', userId: m, seeds: 1, otcRef: 'X', reason: 'the other half' });
  const before = [await usdt(m), await alli(m)];
  const o = { seeds: 1, perTree: '500000' };
  const other = { seeds: 1, returned: '500000' };
  const asked = await fix(id, { ...o, preview: true });
  assert.deepEqual([asked.refund, asked.notRefunded, asked.others], ['500000', '0', other], 'refunding stays the default');
  await assert.rejects(() => fix(id, { seeds: 0, noRefund: true }), /always refunds/);
  const r = await fix(id, { ...o, noRefund: true });
  assert.deepEqual([r.refund, r.notRefunded, r.others], ['0', '500000', other]);
  assert.deepEqual([await usdt(m), await alli(m)], before, 'no balance moves');
  assert.equal(toUnits((await stakeRow(id)).alli_paid), M / 2n);
  const [[told]] = await t.db.query("SELECT body FROM notifications WHERE user_id = ? AND title = 'Your trees were corrected' ORDER BY id DESC LIMIT 1", [m]);
  assert.match(told.body, /500,000 ALLI difference was not refunded/);
  assert.equal((await fix(id, { seeds: 0 })).refund, '500000', 'only what is left in this stake');
  await assertBooksBalance();
});

test('correcting trees paid for in USDT and returned in ALLI refunds the USDT of trees taken away', async () => {
  await settings({ gardenPlantApproval: false, gardenPools: pools({ public: { ...ORANGE, returnSize: '1000000' } }) });
  const m = await user();
  const { stakeId: id } = await buyUsdtSeeds(t.ctx, m, { pool: 'public', seeds: 2, idempotencyKey: key() }); // 100 USDT
  const start = await usdt(m);
  assert.equal((await fix(id, { seeds: 2, perTree: '500000' })).refund, '0', 'a corrected figure on the same trees');
  assert.equal(await usdt(m), start);
  assert.deepEqual([(await fix(id, { seeds: 1 })).refund, await usdt(m) - start], ['50', toUnits('50')]);
  assert.equal(toUnits((await stakeRow(id)).usdt_paid), toUnits('50'));
  const r = await fix(id, { seeds: 0 });
  assert.deepEqual([r.refund, r.paidCurrency, await usdt(m) - start], ['50', 'USDT', toUnits('100')]);
  assert.equal((await stakeRow(id)).status, 'sold');
  await assertBooksBalance();
});

test('a correction can give more only where one staff member may give trees, and never beyond the pool\'s room', async () => {
  await settings({ gardenPlantApproval: false, gardenPools: pools({ public: { ...ORANGE, capSeeds: 3 } }) });
  const m = await user();
  const { id } = await plantForMember(t.ctx, { id: staffA }, { pool: 'public', userId: m, seeds: 1, alliAmount: '1000000', otcRef: 'X', reason: 'gift' });
  await assert.rejects(() => fix(id, { seeds: 4 }), /room for 2 more/);
  await settings({ gardenPlantApproval: true });
  for (const o of [{ seeds: 1, perTree: '1000001' }, { seeds: 2 }, { seeds: 3, perTree: '333333' }]) await assert.rejects(() => fix(id, o), /second staff member/);
  await fix(id, { seeds: 2, perTree: '500000' }); // the same total, in trees of today's size
  await settings({ gardenPlantApproval: false });
  assert.deepEqual((await fix(id, { seeds: 3, perTree: '600000' })).after, { seeds: 3, returned: '1800000' });
  await assertBooksBalance();
});

test('the member\'s portfolio shows every pool, their share and what one membership sale pays them', async () => {
  const a = await user({ activeDays: 30 }); await giveAlli(a, 30); await whitelist(a);
  await stake(a, 'members', 10); await stake(a, 'public', 20);
  const v = await gardenView(t.db, a);
  assert.equal(v.pools.length, 5);
  const m = v.pools.find((p) => p.pool === 'members');
  assert.equal(m.myShare, 0.01);
  assert.equal(m.perMembership, '1');
  assert.equal(m.myPerMembership, '0.01');
  assert.equal(v.pools.find((p) => p.pool === 'owner').canStake, false);
  assert.equal(v.portfolio.seeds, 30);
  assert.equal(v.portfolio.alliStaked, '30000000');
  assert.equal(v.portfolio.perMembership, '0.03');
});

test('the morning dew grows seeds and changes no money table', async () => {
  const a = await user(); await giveAlli(a, 2);
  await stake(a, 'public', 1); await stake(a, 'public', 1);
  const before = JSON.stringify([await count('ledger_entries'), await count('alli_entries'), String(await usdt(a)), String(await alli(a))]);
  assert.equal((await morningDew(t.ctx, a)).grown, 2);
  assert.equal(JSON.stringify([await count('ledger_entries'), await count('alli_entries'), String(await usdt(a)), String(await alli(a))]), before);
});

test('the dry run shows what a sale would pay each pool and what the platform keeps', async () => {
  const a = await user(); await giveAlli(a, 250);
  await stake(a, 'public', 250);
  const r = await dryRun(t.db, { price: '25' });
  assert.deepEqual(r.pools.public, { amount: '1', perSeed: '0.001', paid: '0.25', kept: '0.75' });
  assert.equal(r.buyback, '5');
  assert.equal(r.team, '1.5');
});

test('races: sales paying stakers while members stake and take out keep the books exact', async () => {
  const stakers = await Promise.all(Array.from({ length: 4 }, () => user({ balance: '0' })));
  for (const s of stakers) await giveAlli(s, 10);
  await Promise.all(stakers.map((s) => stake(s, 'public', 5)));
  const buyers = await Promise.all(Array.from({ length: 6 }, () => user()));
  await Promise.all([...buyers.map((b) => sale(b)), ...stakers.map((s) => stake(s, 'public', 5))]);
  await assertBooksBalance();
  const k = key();
  const a = await user({ balance: '0' }); await giveAlli(a, 3);
  const res = await Promise.allSettled(Array.from({ length: 5 }, () => stakeAlli(t.ctx, a, { pool: 'public', seeds: 3, idempotencyKey: k })));
  assert.equal(res.filter((r) => r.status === 'fulfilled' && !r.value.repeated).length, 1);
  assert.equal(await alli(a), 0n);
  await assertBooksBalance();
});

test('over HTTP: the view, staking, picking up and taking out are wired and take an Idempotency-Key', async () => {
  const email = `http${++n}@x.com`;
  const id = await makeUser(t, { email, username: `http_user${n}`, balance: '0', activeDays: 30 });
  await giveAlli(id, 5);
  const { cookie } = await login(t, email);
  const call = (url, payload, k = key()) => t.app.inject({ method: 'POST', url, payload, headers: { cookie, 'idempotency-key': k } });
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/me/garden/stake', payload: { pool: 'public', seeds: 1 }, headers: { cookie } })).statusCode, 400);
  assert.equal((await call('/api/me/garden/stake', { pool: 'public', seeds: 2 })).statusCode, 200);
  const view = (await t.app.inject({ method: 'GET', url: '/api/me/garden', headers: { cookie } })).json();
  assert.equal(view.pools.find((p) => p.pool === 'public').mySeeds, 2);
  assert.equal((await call('/api/me/garden/pick-up', {})).statusCode, 409);
  await sale(await user());
  const picked = (await call('/api/me/garden/pick-up', {})).json();
  assert.equal(picked.amount, '0.002');
  assert.equal((await call(`/api/me/garden/stakes/${view.groves[0].id}/unstake`, { seeds: 1 })).statusCode, 409);
  assert.equal((await call('/api/me/garden/usdt', { seeds: 1 })).statusCode, 402); // open, but this member has no USDT
  assert.equal((await call('/api/me/garden/usdt', { pool: 'public', seeds: 1 })).statusCode, 409); // sold for ALLI
});

test('staff routes: planting needs garden.plant, approval garden.approve by someone else, and the pools page reports', async () => {
  const target = await user();
  const pe = `sp${++n}@x.com`; const ae = `sa${n}@x.com`; const ve = `sv${n}@x.com`;
  await makeUser(t, { email: pe }); await makeUser(t, { email: ae }); await makeUser(t, { email: ve });
  const planter = await staffLogin(t, pe, { permissions: ['garden.plant', 'garden.view'] });
  const approver = await staffLogin(t, ae, { permissions: ['garden.approve', 'garden.view'] });
  const viewer = await staffLogin(t, ve, { permissions: ['garden.view'] });
  const [[u]] = await t.db.query('SELECT email FROM users WHERE id = ?', [target]);
  const body = { pool: 'investors', member: u.email, seeds: 2, otcRef: 'OTC-HTTP', reason: 'deal' };
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/admin/garden/plant', payload: body, headers: { cookie: viewer.cookie } })).statusCode, 403);
  const made = await t.app.inject({ method: 'POST', url: '/api/admin/garden/plant', payload: body, headers: { cookie: planter.cookie } });
  assert.equal(made.statusCode, 200);
  const pid = made.json().id;
  assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/garden/plant/${pid}/approve`, headers: { cookie: planter.cookie } })).statusCode, 403);
  assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/garden/plant/${pid}/approve`, headers: { cookie: approver.cookie } })).statusCode, 200);
  const report = (await t.app.inject({ method: 'GET', url: '/api/admin/garden/pools', headers: { cookie: viewer.cookie } })).json();
  assert.equal(report.pools.find((p) => p.pool === 'investors').seedsStaked, 2);
  const held = await stakeRow(pid);
  const expected = { seeds: held.trees, returned: held.alli_returned_on_sale };
  const correct = (who) => t.app.inject({ method: 'POST', url: `/api/admin/garden/trees/${pid}/correct`, payload: { seeds: 1, reason: 'typo', expected }, headers: { cookie: who.cookie } });
  assert.equal((await correct(planter)).statusCode, 403);
  assert.equal((await correct(approver)).json().after.seeds, 1);
  const pools = await adminPools(t.db);
  assert.equal(pools.pools.length, 5);
  const wl = { pool: 'members', member: u.email, note: 'OTC client' };
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/admin/garden/whitelist', payload: wl, headers: { cookie: viewer.cookie } })).statusCode, 403);
  const boss = `wb${++n}@x.com`; await makeUser(t, { email: boss });
  const manager = await staffLogin(t, boss, { permissions: ['garden.whitelist', 'garden.view'] });
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/admin/garden/whitelist', payload: wl, headers: { cookie: manager.cookie } })).statusCode, 200);
  const found = (await t.app.inject({ method: 'GET', url: `/api/admin/garden/members/search?pool=members&q=${encodeURIComponent(u.email.slice(0, 7))}`, headers: { cookie: viewer.cookie } })).json();
  assert.ok(found.length >= 1 && found.length <= 8);
  const me = found.find((r) => r.userId === target);
  assert.equal(me.email, u.email);
  assert.equal(me.onWhitelist, true);
  assert.deepEqual((await t.app.inject({ method: 'GET', url: '/api/admin/garden/members/search?q=a', headers: { cookie: viewer.cookie } })).json(), []); // too short to search
  const list = (await t.app.inject({ method: 'GET', url: '/api/admin/garden/whitelist?pool=members', headers: { cookie: viewer.cookie } })).json();
  assert.equal(list[0].userId, target);
  assert.equal((await t.app.inject({ method: 'DELETE', url: `/api/admin/garden/whitelist/members/${target}`, headers: { cookie: manager.cookie } })).statusCode, 200);
});

test('the owner\'s pool is a plain dividend: paid to the wallet, no fruit to pick up, reported on its own dashboard', async () => {
  const owner = await user({ balance: '0' });
  const p = await plantForMember(t.ctx, { id: staffA }, { pool: 'owner', userId: owner, seeds: 1000, otcRef: 'OWN', reason: 'owner' });
  await approvePlant(t.ctx, { id: staffB }, p.id);
  await sale(await user()); await sale(await user());
  assert.equal(await usdt(owner), toUnits('6'));
  assert.equal(await count('notifications', `user_id = ${owner} AND kind = 'garden' AND title = 'Your fruit is ready'`), 0);
  assert.equal((await gardenView(t.db, owner)).groves[0].fruit, 0);
  await assert.rejects(() => pickUp(t.ctx, owner), /No fruit/);
  const r = await dividendReport(t.db, owner, { pool: 'owner' });
  assert.equal(r.share, 1);
  assert.equal(r.myPerMembership, '3');
  assert.deepEqual([r.totals.today, r.totals.last7Days, r.totals.allTime, r.totals.sales, r.totals.averagePerSale], ['6', '6', '6', 2, '3']);
  assert.equal(r.series.length, 30);
  assert.equal(r.series.at(-1).amount, '6');
  assert.equal(r.latest.length, 2);
  const email = (await t.db.query('SELECT email FROM users WHERE id = ?', [owner]))[0][0].email;
  const { cookie } = await login(t, email);
  const res = await t.app.inject({ method: 'GET', url: '/api/me/garden/dividends?pool=owner', headers: { cookie } });
  assert.equal(res.json().totals.allTime, '6');
  await assertBooksBalance();
});

test('shown as the Diamond tree, the owner\'s pool has diamonds to collect, and the money is paid the same', async () => {
  await settings({ gardenOwnerView: 'tree' });
  assert.equal((await gardenView(t.db, await user())).ownerView, 'tree');
  const owner = await user({ balance: '0' });
  const p = await plantForMember(t.ctx, { id: staffA }, { pool: 'owner', userId: owner, seeds: 1000, otcRef: 'OWN2', reason: 'owner demo' });
  await approvePlant(t.ctx, { id: staffB }, p.id);
  await sale(await user()); await sale(await user());
  assert.equal(await usdt(owner), toUnits('6'), 'paid straight to the wallet, as in report mode');
  assert.equal((await gardenView(t.db, owner)).groves[0].fruit, 2);
  assert.equal(await count('notifications', `user_id = ${owner} AND kind = 'garden' AND title = 'Your fruit is ready'`), 1);
  const picked = await pickUp(t.ctx, owner);
  assert.ok(picked);
  assert.equal(await usdt(owner), toUnits('6'), 'picking up moves no money');
  await settings({ gardenOwnerView: 'report' });
  assert.equal((await gardenView(t.db, owner)).ownerView, 'report');
  await assertBooksBalance();
});

test('a tree given for an OTC deal returns the ALLI the admin set, not what its seeds are worth', async () => {
  const otc = await user({ balance: '0' });
  const p = await plantForMember(t.ctx, { id: staffA }, { pool: 'members', userId: otc, seeds: 3, alliAmount: '2500000', otcRef: 'OTC-A', reason: 'deal at a discount' });
  await approvePlant(t.ctx, { id: staffB }, p.id);
  const g = (await gardenView(t.db, otc)).groves[0];
  assert.equal(g.alliReturned, '2500000');
  await unstake(t.ctx, otc, g.id, { seeds: 1, idempotencyKey: key(), now: later(95) });
  assert.equal(await alli(otc), toUnits('833333.333333333333333333'.slice(0, 25)), 'a third of 2,500,000, floored');
  await unstake(t.ctx, otc, g.id, { idempotencyKey: key(), now: later(95) });
  assert.equal(await alli(otc), toUnits('2500000'), 'all of it in the end, nothing lost to rounding');
  await assert.rejects(() => plantForMember(t.ctx, { id: staffA }, { pool: 'members', userId: otc, seeds: 1, alliAmount: '-5', otcRef: 'X', reason: 'x' }), /more than 0/);
  await assertBooksBalance();
});

test('several trees of several kinds: one tree is picked up free, all at once costs the collect-all fee in ALLI', async () => {
  await settings({ gardenCollectAllFeeAlli: '50' });
  const a = await user({ balance: '0' }); await giveAlli(a, 6); await whitelist(a);
  await stake(a, 'public', 2); await stake(a, 'public', 2); await stake(a, 'members', 2); // two Oranges and an Apple
  await t.db.query("UPDATE users SET alli_balance = '100' WHERE id = ?", [a]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, 'deposit', '100', '100')", [a]);
  await sale(await user());
  const v = await gardenView(t.db, a);
  assert.equal(v.collectAllFeeAlli, '50');
  assert.equal(v.groves.filter((g) => g.fruit > 0).length, 3);
  const one = await pickUp(t.ctx, a, { stakeId: v.groves[0].id });
  assert.equal(one.feeAlli, '0');
  const all = await pickUp(t.ctx, a);
  assert.equal(all.trees.length, 2);
  assert.equal(all.feeAlli, '50');
  assert.equal(await alli(a), toUnits('50'));
  await sale(await user()); await sale(await user());
  await t.db.query("UPDATE users SET alli_balance = '0' WHERE id = ?", [a]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, 'adjustment', '-50', '0')", [a]).catch(async () => {
    await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after) VALUES (?, 'withdrawal', '-50', '0')", [a]);
  });
  await assert.rejects(() => pickUp(t.ctx, a), /costs 50 ALLI/);
  for (const g of (await gardenView(t.db, a)).groves) await pickUp(t.ctx, a, { stakeId: g.id }); // still free one by one
  await assertBooksBalance();
});

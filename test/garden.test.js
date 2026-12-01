import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin, balance } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import {
  plantCherries, plantMango, approvePlant, rejectPlant, pickFruit, pickAll, sellBack, morningDew, gardenView, adminPools, dryRun,
} from '../src/services/garden.js';
import { toUnits } from '../src/lib/money.js';

let t;
let n = 0;
const HOUR = 3_600_000;
const later = (hours = 2) => new Date(Date.now() + hours * HOUR);
const key = () => `k${Date.now()}-${++n}`;

async function settings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}
const user = (opts = {}) => makeUser(t, { email: `g${++n}@x.com`, username: `g_user${n}`, balance: '1000', ...opts });
const usdt = async (id) => toUnits(await balance(t, id));
const alli = async (id) => toUnits((await t.db.query('SELECT alli_balance FROM users WHERE id = ?', [id]))[0][0].alli_balance);
const count = async (table) => Number((await t.db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);

/** Staff plant a Mango for `member` and a second staff member approves it. */
async function mango(member, trees = 1, planter = staffA, approver = staffB) {
  const p = await plantMango(t.ctx, { id: planter }, { userId: member, trees, otcRef: `OTC-${++n}`, reason: 'test deal' });
  await approvePlant(t.ctx, { id: approver }, p.id);
  return p.id;
}
const cherry = (member, trees = 1) => plantCherries(t.ctx, member, { trees, idempotencyKey: key() });
const sale = (buyer) => buyMembership(t.db, { userId: buyer, idempotencyKey: key() });

async function reset() {
  for (const tbl of ['garden_commissions', 'garden_sales', 'garden_picks', 'garden_inflows', 'garden_activity_plays', 'garden_stakes']) await t.db.query(`DELETE FROM ${tbl}`);
  await t.db.query("UPDATE garden_pools SET total_value = 0, acc_per_unit = 0, rain_total = 0, picked_total = 0");
  await settings({
    membershipPrice: '25', commissionLevels: [], requireActiveMembership: true, alliPriceUsdt: '0.05',
    gardenEnabled: true, gardenShare: '10', gardenSplit: { mango: 60, cherry: 40 },
    gardenTreePrices: { mango: '1000000', cherry: '100' }, gardenLockMonths: 6,
    gardenPools: { mango: { active: true }, cherry: { active: true, maxTreesPerMember: 0 } }, gardenPlantApproval: true,
    gardenCommission: { levels: [], requireActiveMembership: true, onStaffPlantings: false },
  });
}

let staffA; let staffB;
before(async () => {
  t = await setup();
  staffA = await user({ balance: '0' });
  staffB = await user({ balance: '0' });
});
after(async () => { await t.close(); });
beforeEach(reset);

/** Every member's balance equals their ledger sum, and for every pool rain booked = picked + owed + dust, dust >= 0. */
async function assertBooksBalance() {
  const [rows] = await t.db.query(
    `SELECT u.id FROM users u JOIN balances b ON b.user_id = u.id LEFT JOIN ledger_entries le ON le.user_id = u.id
      GROUP BY u.id, b.available HAVING COALESCE(SUM(le.amount), 0) <> b.available`,
  );
  assert.deepEqual(rows, [], 'balances must equal the ledger sum');
  for (const p of await adminPools(t.db)) {
    const dust = toUnits(p.dust);
    assert.ok(dust >= 0n, `${p.pool}: dust must not be negative (${p.dust})`);
    assert.equal(toUnits(p.rainTotal), toUnits(p.pickedTotal) + toUnits(p.unpickedOwed) + dust);
    assert.ok(dust < toUnits('0.000001'), `${p.pool}: dust is only rounding (${p.dust})`);
  }
}

test('rain is shared by value: a Mango and Cherries of 1 and 3 trees, and a sale pays each its part', async () => {
  const a = await user(); const b = await user(); const c = await user(); const buyer = await user();
  await mango(a);
  await cherry(b, 1);
  await cherry(c, 3);
  await sale(buyer); // 25 USDT, no commission: profit 25, rain 2.5 = 1.5 Mango + 1.0 Cherry
  const before = [await usdt(a), await usdt(b), await usdt(c)];
  const ra = await pickFruit(t.ctx, a, (await gardenView(t.db, a)).groves[0].id, { idempotencyKey: key(), now: later() });
  const rb = await pickFruit(t.ctx, b, (await gardenView(t.db, b)).groves[0].id, { idempotencyKey: key(), now: later() });
  const rc = await pickFruit(t.ctx, c, (await gardenView(t.db, c)).groves[0].id, { idempotencyKey: key(), now: later() });
  assert.equal(ra.amount, '1.5');
  assert.equal(rb.amount, '0.25');
  assert.equal(rc.amount, '0.75');
  assert.equal(await usdt(a), before[0] + toUnits('1.5'));
  assert.equal(await usdt(b), before[1] + toUnits('0.25'));
  await assertBooksBalance();
});

test('a Mango weighs by its ALLI price: 1,000,000 ALLI at 0.05 is 50,000 USDT, as 500 Cherries', async () => {
  const a = await user(); await mango(a);
  const [[s]] = await t.db.query('SELECT * FROM garden_stakes WHERE user_id = ?', [a]);
  assert.equal(toUnits(s.value), toUnits('50000'));
  assert.equal(toUnits(s.alli_paid), toUnits('1000000'));
  assert.equal(toUnits(s.alli_returned_on_sale), toUnits('1000000'));
});

test('a failed purchase books no rain, and a share of 0 or a pool with no trees books nothing', async () => {
  const a = await user(); await mango(a);
  const broke = await user({ balance: '1' });
  await assert.rejects(() => sale(broke), /Insufficient/);
  assert.equal(await count('garden_inflows'), 0);
  await settings({ gardenShare: '0' });
  await sale(await user());
  assert.equal(await count('garden_inflows'), 0);
  await settings({ gardenShare: '10' });
  await sale(await user()); // the Cherry pool has no trees: only the Mango pool books
  const [rows] = await t.db.query('SELECT pool FROM garden_inflows');
  assert.deepEqual(rows.map((r) => r.pool), ['mango']);
});

test('profit is the price minus the commission actually paid: a lapsed sponsor\'s skipped share counts as profit', async () => {
  const a = await user(); await mango(a);
  await settings({ commissionLevels: [{ type: 'percent', value: '20' }], gardenSplit: { mango: 100, cherry: 0 } });
  const lapsed = await user({ activeDays: null });
  const paying = await user({ activeDays: 30 });
  const b1 = await user({ sponsorId: lapsed });
  const b2 = await user({ sponsorId: paying });
  await sale(b1); // sponsor lapsed: nothing paid, profit 25, rain 2.5
  await sale(b2); // sponsor paid 5: profit 20, rain 2.0
  const [rows] = await t.db.query('SELECT profit, rain FROM garden_inflows ORDER BY id');
  assert.deepEqual(rows.map((r) => [toUnits(r.profit), toUnits(r.rain)]), [[toUnits('25'), toUnits('2.5')], [toUnits('20'), toUnits('2')]]);
});

test('a tree planted after a sale, or sold back before one, gets nothing from it', async () => {
  const early = await user(); const late = await user(); const buyer = await user();
  await cherry(early, 1);
  await sale(buyer);
  await cherry(late, 1);
  const lateId = (await gardenView(t.db, late)).groves[0].id;
  await assert.rejects(() => pickFruit(t.ctx, late, lateId, { idempotencyKey: key(), now: later() }), /No fruit is ripe/);
  const earlyId = (await gardenView(t.db, early)).groves[0].id;
  await sellBack(t.ctx, early, earlyId, { idempotencyKey: key(), now: later(24 * 190) });
  await sale(buyer);
  assert.equal(await count('garden_inflows'), 2);
  await assertBooksBalance();
});

test('the member\'s view counts fruit and never contains an unpicked amount', async () => {
  const b = await user(); await cherry(b, 2);
  await sale(await user());
  const res = await t.app.inject({ method: 'GET', url: '/api/me/garden', headers: { cookie: (await login(t, `g${n}@x.com`)).cookie } });
  assert.equal(res.statusCode, 200);
  const view = await gardenView(t.db, b);
  assert.deepEqual(view.groves[0].fruit, { ripe: 0, green: 1 });
  const text = JSON.stringify(view);
  assert.ok(!/unpicked|owed/i.test(text));
  assert.ok(!text.includes('0.4'), 'the unpicked amount (0.4 USDT) must not appear anywhere in the view');
  assert.equal(view.groves[0].stage, 'seed');
});

test('picks: the amount equals the sales taken, a repeated key credits once, nothing ripe is a 409 that moves no money', async () => {
  const b = await user(); await cherry(b, 1);
  await sale(await user()); await sale(await user());
  const id = (await gardenView(t.db, b)).groves[0].id;
  const start = await usdt(b);
  await assert.rejects(() => pickFruit(t.ctx, b, id, { idempotencyKey: key(), now: new Date() }), /No fruit is ripe/);
  assert.equal(await usdt(b), start);
  const k = key();
  const first = await pickFruit(t.ctx, b, id, { idempotencyKey: k, now: later() });
  const again = await pickFruit(t.ctx, b, id, { idempotencyKey: k, now: later() });
  assert.equal(first.amount, '2'); // two sales of 25: 10% × 40% × 25 = 1 each, and one Cherry holds the whole pool
  assert.equal(again.repeated, true);
  assert.equal(await usdt(b), start + toUnits('2'));
  await assertBooksBalance();
});

test('picking in any order totals the same, and ten parallel picks of one grove credit it once', async () => {
  const b = await user(); await cherry(b, 1);
  await sale(await user()); await sale(await user()); await sale(await user());
  const id = (await gardenView(t.db, b)).groves[0].id;
  const start = await usdt(b);
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => pickFruit(t.ctx, b, id, { idempotencyKey: key(), now: later() })));
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1, 'only one request finds ripe fruit');
  assert.equal(await usdt(b), start + toUnits('3'));
  await assertBooksBalance();
});

test('pick all takes every ripe grove in one go and is safe to repeat', async () => {
  const b = await user(); await cherry(b, 1); await cherry(b, 2);
  await sale(await user());
  const k = key();
  const start = await usdt(b);
  const r1 = await pickAll(t.ctx, b, { idempotencyKey: k, now: later() });
  const r2 = await pickAll(t.ctx, b, { idempotencyKey: k, now: later() });
  // 1 USDT of rain over groves of 1 and 3... 1 and 2 trees: each floors, so up to a few wei stay behind as dust.
  assert.ok(toUnits(r1.amount) <= toUnits('1') && toUnits(r1.amount) > toUnits('0.999999999999'));
  assert.equal(r2.repeated, true);
  assert.equal(await usdt(b), start + toUnits(r1.amount));
  await assertBooksBalance();
});

test('selling back: refused before the lock, then it picks all fruit, pays the ALLI fixed at planting and stops the rain', async () => {
  const b = await user(); await cherry(b, 1);
  await sale(await user());
  const id = (await gardenView(t.db, b)).groves[0].id;
  await assert.rejects(() => sellBack(t.ctx, b, id, { idempotencyKey: key() }), /locked until/);
  await settings({ alliPriceUsdt: '0.5' }); // the price moves: the sell-back must not care
  const startUsdt = await usdt(b); const startAlli = await alli(b);
  const k = key();
  const out = await sellBack(t.ctx, b, id, { idempotencyKey: k, now: later(24 * 190) });
  assert.equal(out.alliReturned, '2000'); // 100 USDT at 0.05 on planting day
  assert.equal(out.fruitPicked, '1'); // the green fruit too
  assert.equal(await alli(b), startAlli + toUnits('2000'));
  assert.equal(await usdt(b), startUsdt + toUnits('1'));
  assert.equal((await sellBack(t.ctx, b, id, { idempotencyKey: k, now: later(24 * 190) })).repeated, true);
  assert.equal(await alli(b), startAlli + toUnits('2000'));
  const pools = await adminPools(t.db);
  assert.equal(pools.find((p) => p.pool === 'cherry').totalValue, '0');
  await sale(await user());
  assert.equal(await count('garden_inflows'), 1, 'a sold tree shares no more rain');
  await assertBooksBalance();
});

test('a Mango sells back exactly the ALLI it holds', async () => {
  const a = await user(); await mango(a, 2);
  const id = (await gardenView(t.db, a)).groves[0].id;
  const start = await alli(a);
  const out = await sellBack(t.ctx, a, id, { idempotencyKey: key(), now: later(24 * 190) });
  assert.equal(out.alliReturned, '2000000');
  assert.equal(await alli(a), start + toUnits('2000000'));
});

test('staff plantings: a second staff member must approve, rejects leave no tree, and the weight is fixed on approval', async () => {
  const a = await user();
  const p = await plantMango(t.ctx, { id: staffA }, { userId: a, trees: 1, otcRef: 'OTC-1', reason: 'deal' });
  assert.equal(p.status, 'pending_approval');
  await assert.rejects(() => approvePlant(t.ctx, { id: staffA }, p.id), /second staff member/);
  await sale(await user());
  assert.equal(await count('garden_inflows'), 0, 'a pending Mango shares nothing');
  await settings({ alliPriceUsdt: '0.1' });
  const ok = await approvePlant(t.ctx, { id: staffB }, p.id);
  assert.equal(ok.usdtValue, '100000');
  const q = await plantMango(t.ctx, { id: staffA }, { userId: a, trees: 1, otcRef: 'OTC-2', reason: 'deal' });
  await rejectPlant(t.ctx, { id: staffB }, q.id, { reason: 'wrong member' });
  await assert.rejects(() => approvePlant(t.ctx, { id: staffB }, q.id), /not waiting/);
  assert.equal((await gardenView(t.db, a)).groves.filter((g) => g.status === 'active').length, 1);
});

test('Cherry planting needs the Garden open, an ALLI price and the money; a repeated key plants once', async () => {
  const b = await user({ balance: '250' });
  await settings({ gardenEnabled: false });
  await assert.rejects(() => cherry(b), /not open/);
  await settings({ gardenEnabled: true, alliPriceUsdt: '0' });
  await assert.rejects(() => cherry(b), /ALLI price/);
  await settings({ alliPriceUsdt: '0.05' });
  const k = key();
  await plantCherries(t.ctx, b, { trees: 2, idempotencyKey: k });
  const again = await plantCherries(t.ctx, b, { trees: 2, idempotencyKey: k });
  assert.equal(again.repeated, true);
  assert.equal(await usdt(b), toUnits('50'));
  await assert.rejects(() => cherry(b), /Insufficient/);
  await settings({ gardenPools: { mango: { active: true }, cherry: { active: true, maxTreesPerMember: 2 } } });
  await assert.rejects(() => cherry(b), /hold up to 2/);
  await assertBooksBalance();
});

test('Garden commission: paid in the planting to the configured depth, lapsed sponsors skipped, Run\'s levels never apply', async () => {
  await settings({
    commissionLevels: [{ type: 'percent', value: '50' }],
    gardenCommission: { levels: [{ type: 'percent', value: '10' }, { type: 'fixed', value: '2' }, { type: 'percent', value: '1' }], requireActiveMembership: true, onStaffPlantings: false },
  });
  const g3 = await user({ activeDays: 30, balance: '0' });
  const g2 = await user({ activeDays: null, balance: '0', sponsorId: g3 }); // lapsed
  const g1 = await user({ activeDays: 30, balance: '0', sponsorId: g2 });
  const planter = await user({ sponsorId: g1, balance: '500' });
  await plantCherries(t.ctx, planter, { trees: 3, idempotencyKey: key() });
  assert.equal(await usdt(g1), toUnits('30')); // 10% of 300 USDT
  assert.equal(await usdt(g2), 0n); // lapsed: skipped, nothing paid
  assert.equal(await usdt(g3), toUnits('3')); // gen 3 at its own position: 1% of 300
  const [rows] = await t.db.query('SELECT generation, rule FROM garden_commissions ORDER BY generation');
  assert.deepEqual(rows.map((r) => [r.generation, r.rule]), [[1, 'percent:10'], [3, 'percent:1']]);
  await assertBooksBalance();
});

test('a staff-planted Mango pays ALLI commission only when the setting is on, and only percent levels', async () => {
  await settings({ gardenCommission: { levels: [{ type: 'percent', value: '1' }, { type: 'fixed', value: '5' }], requireActiveMembership: false, onStaffPlantings: true } });
  const sponsor = await user({ balance: '0' });
  const a = await user({ sponsorId: sponsor });
  await mango(a, 1);
  assert.equal(await alli(sponsor), toUnits('10000')); // 1% of 1,000,000 ALLI
  assert.equal(await usdt(sponsor), 0n);
});

test('the morning dew grows every seed once and changes no money table', async () => {
  const b = await user(); await cherry(b, 1); await cherry(b, 1);
  await sale(await user());
  const snapshot = async () => JSON.stringify([await Promise.all(['ledger_entries', 'alli_entries', 'garden_inflows', 'garden_picks'].map(count)), String(await usdt(b)), String(await alli(b)), (await adminPools(t.db)).map((p) => [p.totalValue, p.rainTotal, p.pickedTotal])]);
  const before = await snapshot();
  const r = await morningDew(t.ctx, b);
  assert.equal(r.grown, 2);
  assert.equal((await gardenView(t.db, b)).groves.every((g) => g.stage === 'tree'), true);
  assert.equal(await snapshot(), before);
  assert.equal((await morningDew(t.ctx, b)).playedToday, true);
});

test('the dry run shows what a sale would add to each pool', async () => {
  const a = await user(); await mango(a);
  const r = await dryRun(t.db, { price: '25', commission: '5' });
  assert.equal(r.rain, '2'); // (25 - 5) × 10%
  assert.equal(r.pools.mango.rain, '1.2');
  assert.equal(r.pools.mango.booked, true);
  assert.equal(r.pools.cherry.booked, false);
});

test('over HTTP: planting, the view, pick and sell are wired, take an Idempotency-Key, and refuse when too early', async () => {
  const email = `http${++n}@x.com`;
  const id = await makeUser(t, { email, username: `http_user${n}`, balance: '500' });
  const { cookie } = await login(t, email);
  const call = (method, url, payload, k = key()) => t.app.inject({ method, url, payload, headers: { cookie, 'idempotency-key': k } });
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/me/garden/cherry', payload: { trees: 1 }, headers: { cookie } })).statusCode, 400);
  const planted = await call('POST', '/api/me/garden/cherry', { trees: 1 });
  assert.equal(planted.statusCode, 200);
  const view = (await t.app.inject({ method: 'GET', url: '/api/me/garden', headers: { cookie } })).json();
  assert.equal(view.groves.length, 1);
  const gid = view.groves[0].id;
  assert.equal((await call('POST', `/api/me/garden/trees/${gid}/pick`)).statusCode, 409);
  assert.equal((await call('POST', `/api/me/garden/trees/${gid}/sell`)).statusCode, 409);
  assert.equal((await call('POST', '/api/me/garden/activities/morning-dew')).json().grown, 1);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me/garden/picks', headers: { cookie } })).json().items.length, 0);
  assert.equal(await usdt(id), toUnits('400'));
});

test('staff routes: planting needs garden.plant, approval garden.approve by someone else', async () => {
  const target = await user();
  const planterEmail = `sp${++n}@x.com`; const approverEmail = `sa${n}@x.com`; const viewerEmail = `sv${n}@x.com`;
  await makeUser(t, { email: planterEmail }); await makeUser(t, { email: approverEmail }); await makeUser(t, { email: viewerEmail });
  const planter = await staffLogin(t, planterEmail, { permissions: ['garden.plant', 'garden.view'] });
  const approver = await staffLogin(t, approverEmail, { permissions: ['garden.approve', 'garden.view'] });
  const viewer = await staffLogin(t, viewerEmail, { permissions: ['garden.view'] });
  const body = { userId: target, trees: 2, otcRef: 'OTC-HTTP', reason: 'deal' };
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/admin/garden/plant', payload: body, headers: { cookie: viewer.cookie } })).statusCode, 403);
  const made = await t.app.inject({ method: 'POST', url: '/api/admin/garden/plant', payload: body, headers: { cookie: planter.cookie } });
  assert.equal(made.statusCode, 200);
  const pid = made.json().id;
  assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/garden/plant/${pid}/approve`, headers: { cookie: planter.cookie } })).statusCode, 403);
  assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/garden/plant/${pid}/approve`, headers: { cookie: approver.cookie } })).statusCode, 200);
  const trees = (await t.app.inject({ method: 'GET', url: '/api/admin/garden/trees', headers: { cookie: viewer.cookie } })).json();
  assert.ok(trees.rows.some((r) => Number(r.id) === pid && r.status === 'active'));
  const pools = (await t.app.inject({ method: 'GET', url: '/api/admin/garden/pools', headers: { cookie: viewer.cookie } })).json();
  assert.equal(pools.find((p) => p.pool === 'mango').trees, 2);
});

test('races: a membership sale booking rain while the owner picks, and two Cherry plantings with the same key', async () => {
  const b = await user({ balance: '1000' }); await cherry(b, 1);
  await sale(await user());
  const id = (await gardenView(t.db, b)).groves[0].id;
  const buyers = await Promise.all(Array.from({ length: 5 }, () => user()));
  await Promise.all([
    pickFruit(t.ctx, b, id, { idempotencyKey: key(), now: later() }),
    ...buyers.map((x) => sale(x)),
  ]);
  await assertBooksBalance();
  const k = key();
  const c = await user({ balance: '1000' });
  const plantings = await Promise.allSettled(Array.from({ length: 5 }, () => plantCherries(t.ctx, c, { trees: 1, idempotencyKey: k })));
  assert.equal(plantings.filter((p) => p.status === 'fulfilled' && !p.value.repeated).length, 1);
  assert.equal(await usdt(c), toUnits('900'));
  await assertBooksBalance();
});

test('staff can name the member by email or username when planting', async () => {
  const target = await user();
  const [[u]] = await t.db.query('SELECT email, username FROM users WHERE id = ?', [target]);
  const email = `sx${++n}@x.com`;
  await makeUser(t, { email });
  const s = await staffLogin(t, email, { permissions: ['garden.plant', 'garden.view'] });
  const go = (member) => t.app.inject({ method: 'POST', url: '/api/admin/garden/plant', payload: { member, trees: 1, otcRef: 'OTC-M', reason: 'deal' }, headers: { cookie: s.cookie } });
  assert.equal((await go(u.email)).statusCode, 200);
  assert.equal((await go(`@${u.username}`)).statusCode, 200);
  assert.equal((await go('nobody@nowhere.com')).statusCode, 400);
});

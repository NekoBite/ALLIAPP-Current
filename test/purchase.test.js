import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, balance, login, staffLogin } from './helpers.js';
import { buyMembership } from '../src/services/purchase.js';
import { fixPurchaseCommissions } from '../src/services/commissionFix.js';
import { saveSettings, validateSettings, currentSettings } from '../src/services/settings.js';
import { post } from '../src/services/ledger.js';
import { withTx } from '../src/db.js';
import { toUnits } from '../src/lib/money.js';

let t;
before(async () => {
  t = await setup();
  // 10% / 5% / 3% / 2% of 25 USDT = 2.5 / 1.25 / 0.75 / 0.5
  await saveSettings(t.db, {
    actorId: null,
    config: {
      membershipPrice: '25', membershipDays: 30, runCyclesPerMembership: 1, requireActiveMembership: true,
      commissionLevels: [
        { type: 'percent', value: '10' }, { type: 'percent', value: '5' },
        { type: 'percent', value: '3' }, { type: 'percent', value: '2' },
      ],
    },
  });
});
after(async () => { await t.close(); });

/** g5 <- g4 <- g3 <- g2 <- g1 <- buyer ; returns ids */
async function chain(prefix, { inactive = [] } = {}) {
  const ids = {};
  let sponsor = null;
  for (const name of ['g5', 'g4', 'g3', 'g2', 'g1']) {
    ids[name] = await makeUser(t, {
      email: `${prefix}${name}@x.com`, username: `${prefix}${name}`, sponsorId: sponsor,
      activeDays: inactive.includes(name) ? -1 : 30,
    });
    sponsor = ids[name];
  }
  ids.buyer = await makeUser(t, { email: `${prefix}buyer@x.com`, username: `${prefix}buyer`, sponsorId: sponsor, balance: '30' });
  return ids;
}

test('pays 4 generations instantly, stops at gen 4, and debits the buyer', async () => {
  const ids = await chain('a');
  const r = await buyMembership(t.db, { userId: ids.buyer });
  assert.deepEqual(r.commissions.map((c) => [c.generation, c.amount]), [[1, '2.5'], [2, '1.25'], [3, '0.75'], [4, '0.5']]);

  assert.equal(await balance(t, ids.buyer), '5.000000000000000000');
  assert.equal(await balance(t, ids.g1), '2.500000000000000000');
  assert.equal(await balance(t, ids.g4), '0.500000000000000000');
  assert.equal(await balance(t, ids.g5), '0.000000000000000000', 'gen 5 earns nothing');

  const [[u]] = await t.db.query('SELECT run_cycles, membership_expires_at FROM users WHERE id = ?', [ids.buyer]);
  assert.equal(u.run_cycles, 30, 'a membership gives the 30 run cycles of Silver');
  assert.ok(new Date(u.membership_expires_at) > new Date(Date.now() + 29 * 86_400_000));
});

test('a lapsed sponsor is skipped and their share is not passed up', async () => {
  const ids = await chain('b', { inactive: ['g2'] });
  const r = await buyMembership(t.db, { userId: ids.buyer });
  assert.deepEqual(r.commissions.map((c) => c.generation), [1, 3, 4]);
  assert.equal(await balance(t, ids.g2), '0.000000000000000000');
  assert.equal(await balance(t, ids.g5), '0.000000000000000000');
});

/** Runs `fn` with the settings changed (levels, rollupCommission), then puts them back. */
async function withConfig(change, fn) {
  const base = (await currentSettings(t.db)).config;
  await saveSettings(t.db, { actorId: null, config: { ...base, ...change } });
  try { return await fn(); } finally { await saveSettings(t.db, { actorId: null, config: base }); }
}
const withRollup = (fn) => withConfig({ rollupCommission: true }, fn);
const lv = (...pct) => pct.map((v) => ({ type: 'percent', value: String(v) }));

test('rollup: an active upline takes the place of a lapsed sponsor, so every generation is still paid once', async () => {
  await withRollup(async () => {
    const ids = await chain('r1', { inactive: ['g1'] });
    const r = await buyMembership(t.db, { userId: ids.buyer });
    assert.equal(await balance(t, ids.g1), '0.000000000000000000', 'the lapsed sponsor earns nothing');
    assert.equal(await balance(t, ids.g2), '2.500000000000000000', 'Gen 2 takes the Gen 1 rate, and only that');
    assert.equal(await balance(t, ids.g3), '1.250000000000000000');
    assert.equal(await balance(t, ids.g4), '0.750000000000000000');
    assert.equal(await balance(t, ids.g5), '0.500000000000000000', 'the chain goes on past the fourth sponsor to fill the last level');
    assert.deepEqual(r.commissions.map((c) => [c.generation, c.amount, c.movedUpFor ?? null]),
      [[1, '2.5', 'r1g1'], [2, '1.25', 'r1g1'], [3, '0.75', 'r1g1'], [4, '0.5', 'r1g1']]);
    const [rows] = await t.db.query('SELECT generation, rolled_from_id, ledger_entry_id FROM commissions WHERE purchase_id = ? ORDER BY generation', [r.purchaseId]);
    assert.deepEqual(rows.map((x) => Number(x.generation)), [1, 2, 3, 4], 'one row per level');
    assert.ok(rows.every((x) => Number(x.rolled_from_id) === ids.g1 && x.ledger_entry_id));
    const [[p]] = await t.db.query('SELECT commission_total FROM purchases WHERE id = ?', [r.purchaseId]);
    assert.equal(Number(p.commission_total), 5, 'never more than the levels add up to');
  });
});

test('rollup: several lapsed sponsors in a row, a lapsed sponsor in the middle, and nobody active', async () => {
  await withRollup(async () => {
    const two = await chain('r2', { inactive: ['g1', 'g2'] });
    await buyMembership(t.db, { userId: two.buyer });
    assert.equal(await balance(t, two.g3), '2.500000000000000000');
    assert.equal(await balance(t, two.g4), '1.250000000000000000');
    assert.equal(await balance(t, two.g5), '0.750000000000000000');
    assert.equal(await balance(t, two.g1), '0.000000000000000000');

    const mid = await chain('r3', { inactive: ['g4'] });
    const rm = await buyMembership(t.db, { userId: mid.buyer });
    assert.equal(await balance(t, mid.g4), '0.000000000000000000');
    assert.equal(await balance(t, mid.g5), '0.500000000000000000', 'Gen 5 takes the Gen 4 level');
    assert.deepEqual(rm.commissions.map((c) => [c.generation, c.movedUpFor ?? null]), [[1, null], [2, null], [3, null], [4, 'r3g4']]);

    const none = await chain('r4', { inactive: ['g1', 'g2', 'g3', 'g4', 'g5'] });
    assert.deepEqual((await buyMembership(t.db, { userId: none.buyer })).commissions, []);
  });
});

test('rollup is off by default: the lapsed share stays with the platform', async () => {
  const ids = await chain('r5', { inactive: ['g1'] });
  await buyMembership(t.db, { userId: ids.buyer });
  assert.equal(await balance(t, ids.g2), '1.250000000000000000');
  assert.equal(await balance(t, ids.g5), '0.000000000000000000');
});

test('correcting an old purchase: the upline paid twice has the extra commission cancelled, once', async () => {
  // The Night88 case: levels 20 / 10 / 10 / 10 %, Gen 1 lapsed, made with rollup off. Then the first correction (an upline
  // got the Gen 1 share on top of their own Gen 2 share) paid Gen 2 twice.
  await withConfig({ commissionLevels: lv(20, 10, 10, 10) }, async () => {
    const ids = await chain('fx', { inactive: ['g1'] });
    const r = await buyMembership(t.db, { userId: ids.buyer });
    await withTx(t.db, async (conn) => {
      const ledgerId = await post(conn, { userId: ids.g2, amount: toUnits('5'), kind: 'commission', refType: 'purchase', refId: r.purchaseId });
      await conn.query("INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, 1, 5, 'percent:20', ?, ?)", [r.purchaseId, ids.g2, ids.g1, ledgerId]);
      await conn.query('UPDATE purchases SET commission_total = commission_total + 5 WHERE id = ?', [r.purchaseId]);
    });
    assert.equal(await balance(t, ids.g2), '7.500000000000000000');

    const dry = await fixPurchaseCommissions(t.db, { purchaseId: r.purchaseId });
    assert.deepEqual(dry.plan.map((x) => [x.action, x.generation, x.member, x.amount, x.done]), [['cancel', 2, 'fxg2', '2.5', false]]);
    assert.equal(dry.unchecked.length, 1, 'a level could go to an upline above the ones the purchase looked at');
    assert.equal(await balance(t, ids.g2), '7.500000000000000000', 'a dry run changes nothing');

    const done = await fixPurchaseCommissions(t.db, { purchaseId: r.purchaseId, confirm: true });
    assert.equal(done.plan[0].done, true);
    assert.equal(await balance(t, ids.g2), '5.000000000000000000', 'Gen 2 now has the Gen 1 rate, once');
    assert.equal(await balance(t, ids.g3), '2.500000000000000000');
    assert.equal(await balance(t, ids.g4), '2.500000000000000000');
    const [cs] = await t.db.query('SELECT generation, beneficiary_id, amount FROM commissions WHERE purchase_id = ? ORDER BY generation', [r.purchaseId]);
    assert.deepEqual(cs.map((c) => [Number(c.generation), Number(c.beneficiary_id), Number(c.amount)]), [[1, ids.g2, 5], [3, ids.g3, 2.5], [4, ids.g4, 2.5]]);
    const [[pr]] = await t.db.query('SELECT commission_total FROM purchases WHERE id = ?', [r.purchaseId]);
    assert.equal(Number(pr.commission_total), 10);
    assert.ok((await t.db.query("SELECT id FROM audit_log WHERE action = 'commission.fix'"))[0].length);
    const [[le]] = await t.db.query("SELECT amount, kind, ref_type FROM ledger_entries WHERE user_id = ? ORDER BY id DESC LIMIT 1", [ids.g2]);
    assert.deepEqual([Number(le.amount), le.kind, le.ref_type], [-2.5, 'adjustment', 'commission_correction']);

    const again = await fixPurchaseCommissions(t.db, { purchaseId: r.purchaseId, confirm: true });
    assert.deepEqual(again.plan, [], 'nothing left to correct');
    assert.equal(await balance(t, ids.g2), '5.000000000000000000');
  });
});

test('correcting a purchase refuses to take back money already spent, and a changed chain', async () => {
  await withConfig({ commissionLevels: lv(20, 10, 10, 10) }, async () => {
    const ids = await chain('fy', { inactive: ['g1'] });
    const r = await buyMembership(t.db, { userId: ids.buyer });
    await withTx(t.db, async (conn) => {
      const ledgerId = await post(conn, { userId: ids.g2, amount: toUnits('5'), kind: 'commission', refType: 'purchase', refId: r.purchaseId });
      await conn.query("INSERT INTO commissions (purchase_id, beneficiary_id, generation, amount, rule, rolled_from_id, ledger_entry_id) VALUES (?, ?, 1, 5, 'percent:20', ?, ?)", [r.purchaseId, ids.g2, ids.g1, ledgerId]);
    });
    // They spend most of it (through the ledger, so balances still match it): 7.5 - 6 = 1.5, less than the 2.5 to take back.
    await withTx(t.db, (conn) => post(conn, { userId: ids.g2, amount: -toUnits('6'), kind: 'withdrawal', refType: 'withdrawal', refId: 0 }));
    await assert.rejects(() => fixPurchaseCommissions(t.db, { purchaseId: r.purchaseId, confirm: true }), /already spent/);
    const [[left]] = await t.db.query('SELECT COUNT(*) AS n FROM commissions WHERE purchase_id = ?', [r.purchaseId]);
    assert.equal(Number(left.n), 4, 'nothing was changed');

    await t.db.query('UPDATE users SET sponsor_id = ? WHERE id = ?', [ids.g3, ids.g1]);
    await assert.rejects(() => fixPurchaseCommissions(t.db, { purchaseId: r.purchaseId, confirm: true }), /chain/);
  });
});

test('membership time and run cycles stack on renewal', async () => {
  const ids = await chain('c');
  await buyMembership(t.db, { userId: ids.buyer });
  await withTx(t.db, (conn) => post(conn, { userId: ids.buyer, amount: toUnits('25'), kind: 'adjustment' }));
  await buyMembership(t.db, { userId: ids.buyer });
  const [[u]] = await t.db.query('SELECT run_cycles, membership_expires_at FROM users WHERE id = ?', [ids.buyer]);
  assert.equal(u.run_cycles, 60);
  assert.ok(new Date(u.membership_expires_at) > new Date(Date.now() + 59 * 86_400_000));
});

test('insufficient balance changes nothing', async () => {
  const sponsor = await makeUser(t, { email: 'd-s@x.com', username: 'd_s', activeDays: 30 });
  const poor = await makeUser(t, { email: 'd-p@x.com', username: 'd_p', sponsorId: sponsor, balance: '24.99' });
  await assert.rejects(buyMembership(t.db, { userId: poor }), (e) => e.statusCode === 402);
  assert.equal(await balance(t, poor), '24.990000000000000000');
  assert.equal(await balance(t, sponsor), '0.000000000000000000');
  const [[{ n }]] = await t.db.query('SELECT COUNT(*) AS n FROM purchases WHERE user_id = ?', [poor]);
  assert.equal(n, 0);
});

test('concurrent purchases cannot overspend', async () => {
  const buyer = await makeUser(t, { email: 'e@x.com', username: 'e_buyer', balance: '30' });
  const results = await Promise.allSettled([1, 2, 3].map(() => buyMembership(t.db, { userId: buyer })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await balance(t, buyer), '5.000000000000000000');
});

test('the same idempotency key buys only once', async () => {
  const buyer = await makeUser(t, { email: 'f@x.com', username: 'f_buyer', balance: '100' });
  const a = await buyMembership(t.db, { userId: buyer, idempotencyKey: 'k1' });
  const b = await buyMembership(t.db, { userId: buyer, idempotencyKey: 'k1' });
  assert.equal(b.duplicate, true);
  assert.equal(b.purchaseId, a.purchaseId);
  assert.equal(await balance(t, buyer), '75.000000000000000000');
});

test('ledger always matches balances', async () => {
  const [rows] = await t.db.query(
    `SELECT b.user_id FROM balances b LEFT JOIN (SELECT user_id, SUM(amount) s FROM ledger_entries GROUP BY user_id) l
       ON l.user_id = b.user_id WHERE b.available <> COALESCE(l.s, 0)`,
  );
  assert.deepEqual(rows, []);
});

test('settings that would pay out more than the price are refused', () => {
  const base = { membershipPrice: '25', membershipDays: 30, runCyclesPerMembership: 1 };
  assert.throws(() => validateSettings({ ...base, commissionLevels: [{ type: 'percent', value: '60' }, { type: 'percent', value: '41' }] }), /exceeds/);
  assert.throws(() => validateSettings({ ...base, commissionLevels: [{ type: 'fixed', value: '20' }, { type: 'fixed', value: '5.01' }] }), /exceeds/);
  assert.throws(() => validateSettings({ ...base, commissionLevels: [{ type: 'percent', value: '-1' }] }), /negative/);
  assert.throws(() => validateSettings({ ...base, membershipPrice: '0', commissionLevels: [] }), /greater than 0/);
  const ok = validateSettings({ ...base, commissionLevels: [{ type: 'fixed', value: '5' }, { type: 'percent', value: '20' }] });
  assert.equal(ok.commissionLevels.length, 2);
});

test('admin can change commission rates; past purchases keep the rate they used', async () => {
  const adminId = await makeUser(t, { email: 'admin@x.com', username: 'boss' });
  const { cookie } = await staffLogin(t, 'admin@x.com');

  const before = await currentSettings(t.db);
  const res = await t.app.inject({
    method: 'PUT', url: '/api/admin/settings', headers: { cookie },
    payload: { note: 'promo', config: { ...before.config, commissionLevels: [{ type: 'fixed', value: '5' }] } },
  });
  assert.equal(res.statusCode, 200, res.body);

  const sponsor = await makeUser(t, { email: 'g-s@x.com', username: 'g_s', activeDays: 30 });
  const buyer = await makeUser(t, { email: 'g-b@x.com', username: 'g_b', sponsorId: sponsor, balance: '25' });
  const r = await buyMembership(t.db, { userId: buyer });
  assert.deepEqual(r.commissions.map((c) => c.amount), ['5']);

  const [[old]] = await t.db.query("SELECT rule FROM commissions WHERE generation = 1 ORDER BY id LIMIT 1");
  assert.equal(old.rule, 'percent:10');

  const [[a]] = await t.db.query("SELECT actor_id FROM audit_log WHERE action = 'settings.update' ORDER BY id DESC LIMIT 1");
  assert.equal(a.actor_id, adminId);

  const bad = await t.app.inject({
    method: 'PUT', url: '/api/admin/settings', headers: { cookie },
    payload: { config: { ...before.config, commissionLevels: [{ type: 'fixed', value: '26' }] } },
  });
  assert.equal(bad.statusCode, 400);
});

test('the downline lists generations 1-4 by username, without emails', async () => {
  const [[top]] = await t.db.query("SELECT id FROM users WHERE username = 'ag5'");
  await t.db.query("UPDATE users SET role = 'user' WHERE id = ?", [top.id]);
  const { cookie } = await login(t, 'ag5@x.com');
  const res = (await t.app.inject({ method: 'GET', url: '/api/me/downline', headers: { cookie } })).json();
  // Settings now have 1 level (changed in the previous test), so depth follows the settings.
  assert.equal(res.generations, 1);
  assert.deepEqual(res.members.map((m) => [m.generation, m.username]), [[1, 'ag4']]);
  assert.ok(!JSON.stringify(res).includes('@'));
});

test('the downline says who sits under whom, with keys that mean nothing outside the answer', async () => {
  // Two paid generations, so the tree below reaches gen 2 (an earlier test left one).
  await makeUser(t, { email: 'tree-admin@x.com', username: 'treeadmin' });
  const admin = await staffLogin(t, 'tree-admin@x.com');
  const before = await currentSettings(t.db);
  const set = await t.app.inject({
    method: 'PUT', url: '/api/admin/settings', headers: { cookie: admin.cookie },
    payload: { config: { ...before.config, commissionLevels: [{ type: 'percent', value: '20' }, { type: 'percent', value: '10' }] } },
  });
  assert.equal(set.statusCode, 200, set.body);

  const root = await makeUser(t, { email: 'tree-root@x.com', username: 'treeroot' });
  const a = await makeUser(t, { email: 'tree-a@x.com', username: 'treea', sponsorId: root });
  const b = await makeUser(t, { email: 'tree-b@x.com', username: 'treeb', sponsorId: root });
  await makeUser(t, { email: 'tree-a1@x.com', username: 'treea1', sponsorId: a });
  await makeUser(t, { email: 'tree-b1@x.com', sponsorId: b }); // no username yet
  const { cookie } = await login(t, 'tree-root@x.com');
  const res = (await t.app.inject({ method: 'GET', url: '/api/me/downline', headers: { cookie } })).json();
  const byName = new Map(res.members.map((m) => [m.username, m]));
  assert.equal(byName.get('treea').parent, null, 'a direct invite sits under the viewer');
  assert.equal(byName.get('treeb').parent, null);
  assert.equal(byName.get('treea1').parent, byName.get('treea').key, 'gen 2 sits under the gen 1 member who invited them');
  assert.equal(byName.get(null).parent, byName.get('treeb').key, 'a member with no username is still placed');
  assert.equal(new Set(res.members.map((m) => m.key)).size, res.members.length, 'keys are unique');
  for (const m of res.members) {
    assert.match(m.key, /^m\d+$/);
    assert.equal(m.id, undefined);
    assert.equal(m.sponsorId, undefined);
  }
  assert.ok(!JSON.stringify(res).includes('@'));
});

test('balances stay exact for amounts floating point cannot represent (0.1, 0.2, 50.01, 18-decimal dust)', async () => {
  const u = await makeUser(t, { email: 'exact@x.com', username: 'exact' });
  await withTx(t.db, async (conn) => {
    for (const a of ['0.1', '0.2', '200', '0.000000000000000001']) await post(conn, { userId: u, amount: toUnits(a), kind: 'adjustment' });
    for (const a of ['50.01', '0.3']) await post(conn, { userId: u, amount: -toUnits(a), kind: 'adjustment' });
  });
  assert.equal(await balance(t, u), '149.990000000000000001');
  // The "never negative" guard must compare exactly too: draining to zero works, one unit more fails.
  await withTx(t.db, (conn) => post(conn, { userId: u, amount: -toUnits('149.990000000000000001'), kind: 'adjustment' }));
  assert.equal(await balance(t, u), '0.000000000000000000');
  await assert.rejects(withTx(t.db, (conn) => post(conn, { userId: u, amount: -1n, kind: 'adjustment' })), (e) => e.statusCode === 402);
});

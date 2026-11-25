import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import { googleSignIn } from '../src/services/auth.js';
import { addStaff } from '../src/services/staff.js';
import { grantSignupRunCycles, adjustRunCycles } from '../src/services/runcycles.js';
import { withTx } from '../src/db.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const cyclesOf = async (id) => Number((await t.db.query('SELECT run_cycles FROM users WHERE id = ?', [id]))[0][0].run_cycles);
const idOf = async (email) => (await t.db.query('SELECT id FROM users WHERE email = ?', [email]))[0][0].id;
const entries = async (id) => (await t.db.query('SELECT * FROM run_cycle_entries WHERE user_id = ? ORDER BY id', [id]))[0];

// ============================== free run cycle at sign-up ==============================

test('migrated defaults: 1 free sign-up run cycle, at most 300 per manual change', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.signupRunCycles, 1);
  assert.equal(config.maxRunCycleAdjustment, 300);
  const info = (await req('GET', '/api/public/info')).json();
  assert.equal(info.signupRunCycles, 1);
});

test('email sign-up gives 1 free run cycle, recorded once; signing in again gives nothing', async () => {
  const { cookie } = await login(t, 'free1@x.com');
  const id = await idOf('free1@x.com');
  assert.equal(await cyclesOf(id), 1);
  const rows = await entries(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'signup');
  assert.equal(rows[0].amount, 1);
  assert.equal(rows[0].balance_after, 1);
  assert.equal(rows[0].grant_key, 'signup');
  assert.equal(rows[0].actor_id, null);

  assert.equal((await req('GET', '/api/me', cookie)).json().runCycles, 1);
  await login(t, 'free1@x.com'); // second sign-in
  await login(t, 'free1@x.com');
  assert.equal(await cyclesOf(id), 1);
  assert.equal((await entries(id)).length, 1);

  const hist = (await req('GET', '/api/me/run-cycles', cookie)).json();
  assert.deepEqual(hist.map((h) => [h.kind, h.amount, h.balanceAfter]), [['signup', 1, 1]]);
});

test('Google sign-up gives the free run cycle too; a later Google sign-in does not repeat it', async () => {
  await googleSignIn(t.ctx, { sub: 'g-sub-1', email: 'goog1@x.com' }, null);
  const id = await idOf('goog1@x.com');
  assert.equal(await cyclesOf(id), 1);
  await googleSignIn(t.ctx, { sub: 'g-sub-1', email: 'goog1@x.com' }, null);
  assert.equal(await cyclesOf(id), 1);
  assert.equal((await entries(id)).length, 1);
});

test('existing members, staff added in the back office and test-made users get no sign-up grant', async () => {
  const old = await makeUser(t, { email: 'old@x.com', username: 'oldie' }); // account that "already existed"
  assert.equal(await cyclesOf(old), 0);
  await login(t, 'old@x.com'); // first sign-in of an existing account is not a sign-up
  assert.equal(await cyclesOf(old), 0);
  assert.equal((await entries(old)).length, 0);

  const boss = await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE id = ?", [boss]);
  const { id } = await addStaff(t.ctx, { id: boss }, { email: 'newstaff@x.com', role: 'admin', permissions: ['members.view'] });
  assert.equal(await cyclesOf(id), 0);
  await login(t, 'newstaff@x.com'); // staff row already exists, so signing in is not a sign-up either
  assert.equal(await cyclesOf(id), 0);
});

test('the grant follows the setting: 0 switches it off, 3 gives three; every grant keeps the settings version', async () => {
  await patch({ signupRunCycles: 0 });
  await login(t, 'off@x.com');
  const off = await idOf('off@x.com');
  assert.equal(await cyclesOf(off), 0);
  assert.equal((await entries(off)).length, 0);
  assert.equal((await req('GET', '/api/public/info')).json().signupRunCycles, 0);

  await patch({ signupRunCycles: 3 });
  await login(t, 'three@x.com');
  const three = await idOf('three@x.com');
  assert.equal(await cyclesOf(three), 3);
  const [row] = await entries(three);
  assert.equal(row.amount, 3);
  const { id: versionId } = await currentSettings(t.db);
  assert.equal(Number(row.config_version_id), Number(versionId));
  await patch({ signupRunCycles: 1 });
});

test('the database refuses a second sign-up grant, even if the code asks twice', async () => {
  await login(t, 'twice@x.com');
  const id = await idOf('twice@x.com');
  await assert.rejects(withTx(t.db, (conn) => grantSignupRunCycles(conn, id)), /Duplicate entry|ER_DUP_ENTRY/);
  assert.equal(await cyclesOf(id), 1); // the failed attempt rolled back, nothing added
  assert.equal((await entries(id)).length, 1);
});

test('a free run cycle is not revenue, pays no commission, and stacks with a bought membership', async () => {
  const sponsor = await makeUser(t, { email: 'sp@x.com', username: 'sponsor', activeDays: 30 });
  const before = await balance(t, sponsor);
  await login(t, 'child@x.com', 'sponsor');
  const child = await idOf('child@x.com');
  assert.equal((await t.db.query('SELECT sponsor_id FROM users WHERE id = ?', [child]))[0][0].sponsor_id, sponsor);
  assert.equal(await cyclesOf(child), 1);
  assert.equal(await balance(t, sponsor), before); // no commission for the sponsor
  assert.equal((await t.db.query('SELECT COUNT(*) AS n FROM purchases WHERE user_id = ?', [child]))[0][0].n, 0);
  assert.equal((await t.db.query('SELECT COUNT(*) AS n FROM ledger_entries WHERE user_id = ?', [child]))[0][0].n, 0);

  await t.db.query("UPDATE balances SET available = 25 WHERE user_id = ?", [child]);
  await t.db.query("INSERT INTO ledger_entries (user_id, amount, kind) VALUES (?, 25, 'adjustment')", [child]);
  await buyMembership(t.db, { userId: child });
  assert.equal(await cyclesOf(child), 31); // 1 free + 30 with the membership (Silver)
});

// ============================== manual changes by staff ==============================

async function adminWith(email, permissions) {
  await makeUser(t, { email, username: email.split('@')[0] });
  return (await staffLogin(t, email, { permissions })).cookie;
}
const post = (cookie, id, body) => req('POST', `/api/admin/members/${id}/run-cycles`, cookie, body);

test('the new permission is listed, and only staff who hold it can change run cycles', async () => {
  const member = await makeUser(t, { email: 'target@x.com', username: 'target' });
  const without = await adminWith('nope@x.com', ['members.view', 'members.manage']);
  const withPerm = await adminWith('yes@x.com', ['members.view', 'members.run_cycles']);

  const me = (await req('GET', '/api/admin/me', withPerm)).json();
  assert.ok(me.permissions.includes('members.run_cycles'));
  assert.ok('members.run_cycles' in me.permissionLabels);

  assert.equal((await post(without, member, { change: 5, reason: 'x' })).statusCode, 403);
  assert.equal((await post(undefined, member, { change: 5, reason: 'x' })).statusCode, 401);
  const { cookie: memberCookie } = await login(t, 'target@x.com');
  assert.equal((await post(memberCookie, member, { change: 5, reason: 'x' })).statusCode, 403);
  assert.equal(await cyclesOf(member), 0);

  const ok = await post(withPerm, member, { change: 5, reason: 'Outage compensation', note: 'Sorry for the outage' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual([ok.json().before, ok.json().after], [0, 5]);
  assert.equal(await cyclesOf(member), 5);

  const sup = await adminWith('sup@x.com', null);
  await t.db.query("UPDATE users SET role = 'superadmin', permissions = NULL WHERE email = 'sup@x.com'");
  const { cookie: supCookie } = await login(t, 'sup@x.com');
  assert.equal((await post(supCookie, member, { change: -2, reason: 'Correction' })).statusCode, 200);
  assert.equal(await cyclesOf(member), 3);
  void sup;
});

test('a change is recorded with who, why and the member-facing note; the audit log has it; the member never sees the reason', async () => {
  const member = await makeUser(t, { email: 'rec@x.com', username: 'recorded' });
  const staffEmail = 'recorder@x.com';
  const cookie = await adminWith(staffEmail, ['members.view', 'members.run_cycles']);
  const staffId = await idOf(staffEmail);
  await post(cookie, member, { change: 10, reason: 'Internal: promo for Run Week', note: 'Bonus from the ALLI Run team' });
  await post(cookie, member, { change: -4, reason: 'Internal: duplicate bonus' });

  const rows = await entries(member);
  assert.deepEqual(rows.map((r) => [r.kind, r.amount, r.balance_after]), [['admin_adjustment', 10, 10], ['admin_adjustment', -4, 6]]);
  assert.equal(Number(rows[0].actor_id), staffId);
  assert.equal(rows[0].reason, 'Internal: promo for Run Week');
  assert.equal(rows[0].note, 'Bonus from the ALLI Run team');
  assert.equal(rows[1].note, null);
  assert.equal(rows[0].grant_key, null);

  const [[a]] = await t.db.query("SELECT actor_id, details FROM audit_log WHERE action = 'member.adjust_run_cycles' ORDER BY id DESC LIMIT 1");
  assert.equal(Number(a.actor_id), staffId);
  const d = typeof a.details === 'string' ? JSON.parse(a.details) : a.details;
  assert.deepEqual([d.userId, d.change, d.before, d.after, d.reason], [member, -4, 10, 6, 'Internal: duplicate bonus']);

  // Staff view: reason and actor are included.
  const detail = (await req('GET', `/api/admin/members/${member}`, cookie)).json();
  assert.equal(detail.member.run_cycles, 6);
  assert.deepEqual(detail.runCycleEntries.map((e) => e.amount), [-4, 10]);
  assert.equal(detail.runCycleEntries[1].reason, 'Internal: promo for Run Week');
  assert.equal(detail.runCycleEntries[1].actor, staffEmail);

  // Member view: note and totals only. No reason, no staff identity.
  const { cookie: mc } = await login(t, 'rec@x.com');
  const mine = (await req('GET', '/api/me/run-cycles', mc)).json();
  assert.deepEqual(mine.map((e) => [e.amount, e.balanceAfter, e.note]), [[-4, 6, null], [10, 10, 'Bonus from the ALLI Run team']]);
  assert.equal(JSON.stringify(mine).includes('Internal'), false);
  assert.equal(JSON.stringify(mine).includes(staffEmail), false);
});

test('bad input is refused: zero, fractions, text, no reason, over the limit, or below zero', async () => {
  const member = await makeUser(t, { email: 'bad@x.com', username: 'badinput' });
  const cookie = await adminWith('strict@x.com', ['members.run_cycles']);
  const bad = async (body, re) => {
    const r = await post(cookie, member, body);
    assert.equal(r.statusCode, 400, JSON.stringify(body));
    assert.match(r.json().error, re);
  };
  await bad({ change: 0, reason: 'x' }, /whole number/);
  await bad({ change: 1.5, reason: 'x' }, /whole number/);
  await bad({ change: '5', reason: 'x' }, /whole number/);
  await bad({ reason: 'x' }, /whole number/);
  await bad({ change: 5 }, /reason/i);
  await bad({ change: 5, reason: '   ' }, /reason/i);
  await bad({ change: 5, reason: 'x'.repeat(301) }, /at most 300/);
  await bad({ change: 5, reason: 'x', note: 'n'.repeat(201) }, /at most 200/);
  await bad({ change: 301, reason: 'x' }, /at most 300/);
  await bad({ change: -301, reason: 'x' }, /at most 300/);
  await bad({ change: -1, reason: 'x' }, /only has 0 run cycles/);
  assert.equal(await cyclesOf(member), 0);
  assert.equal((await entries(member)).length, 0);

  assert.equal((await post(cookie, 999999, { change: 1, reason: 'x' })).statusCode, 404);

  await post(cookie, member, { change: 300, reason: 'the limit itself is allowed' });
  assert.equal(await cyclesOf(member), 300);
  await bad({ change: -301, reason: 'x' }, /at most 300/);
  assert.equal((await post(cookie, member, { change: -300, reason: 'back to zero' })).statusCode, 200);
  assert.equal(await cyclesOf(member), 0);
});

test('the per-change limit is a setting', async () => {
  const member = await makeUser(t, { email: 'lim@x.com', username: 'limited' });
  const cookie = await adminWith('limiter@x.com', ['members.run_cycles']);
  await patch({ maxRunCycleAdjustment: 10 });
  assert.equal((await post(cookie, member, { change: 11, reason: 'x' })).statusCode, 400);
  assert.equal((await post(cookie, member, { change: 10, reason: 'x' })).statusCode, 200);
  await patch({ maxRunCycleAdjustment: 300 });
});

test('"set to" sends the count the admin saw; if the member bought cycles meanwhile the change is refused, not overwritten', async () => {
  const member = await makeUser(t, { email: 'race@x.com', username: 'racer', balance: '25' });
  const cookie = await adminWith('careful@x.com', ['members.run_cycles']);
  await post(cookie, member, { change: 3, reason: 'seed' });

  // The admin opens the member (3 run cycles), meanwhile the member buys a membership (+30).
  await buyMembership(t.db, { userId: member });
  assert.equal(await cyclesOf(member), 33);

  // The admin's "set to 5" becomes +2 with expected = 3, and is refused.
  const stale = await post(cookie, member, { change: 2, expected: 3, reason: 'set to 5' });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error, /now 33/);
  assert.equal(await cyclesOf(member), 33);

  // A plain "add 2" needs no expected count and does what was meant.
  assert.equal((await post(cookie, member, { change: 2, reason: 'add two' })).statusCode, 200);
  assert.equal(await cyclesOf(member), 35);
  // And "set to" with the right count works.
  assert.equal((await post(cookie, member, { change: -30, expected: 35, reason: 'set to 5' })).statusCode, 200);
  assert.equal(await cyclesOf(member), 5);
});

test('changes never touch money: no balance, ledger, purchase or commission is created', async () => {
  const sponsor = await makeUser(t, { email: 'msp@x.com', username: 'moneysp', activeDays: 30 });
  const member = await makeUser(t, { email: 'mm@x.com', username: 'moneym', sponsorId: sponsor, balance: '7' });
  const cookie = await adminWith('moneyless@x.com', ['members.run_cycles']);
  const snap = async () => JSON.stringify([
    await balance(t, sponsor), await balance(t, member),
    (await t.db.query('SELECT COUNT(*) AS n FROM ledger_entries'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM purchases'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM commissions'))[0][0].n,
  ]);
  const before = await snap();
  await post(cookie, member, { change: 50, reason: 'gift' });
  await post(cookie, member, { change: -20, reason: 'gift reversed' });
  assert.equal(await snap(), before);
  assert.equal(await cyclesOf(member), 30);
});

test('simultaneous changes all land and the running totals are consistent', async () => {
  const member = await makeUser(t, { email: 'conc@x.com', username: 'concurrent' });
  const actor = { id: await idOf('conc@x.com') };
  await Promise.all(Array.from({ length: 12 }, (_, i) => adjustRunCycles(t.ctx, actor, { userId: member, change: 1, reason: `n${i}` })));
  assert.equal(await cyclesOf(member), 12);
  const rows = await entries(member);
  assert.deepEqual(rows.map((r) => r.balance_after), Array.from({ length: 12 }, (_, i) => i + 1));
  // The history always adds up to the member's current run cycles.
  assert.equal(rows.reduce((s, r) => s + r.amount, 0), await cyclesOf(member));
});

test('who can change which setting: sign-up run cycles need the commission permission, the limit needs settings', async () => {
  const commission = await adminWith('commer@x.com', ['commission.edit']);
  const settings = await adminWith('setter@x.com', ['settings.edit']);
  const put = (cookie, config) => req('PUT', '/api/admin/settings', cookie, { config });

  assert.equal((await put(commission, { signupRunCycles: 2 })).statusCode, 200);
  assert.equal((await put(settings, { signupRunCycles: 5 })).statusCode, 403);
  assert.equal((await put(settings, { maxRunCycleAdjustment: 50 })).statusCode, 200);
  assert.equal((await put(commission, { maxRunCycleAdjustment: 60 })).statusCode, 403);
  assert.equal((await put(commission, { signupRunCycles: -1 })).statusCode, 400);
  assert.equal((await put(commission, { signupRunCycles: 1.5 })).statusCode, 400);
  assert.equal((await put(settings, { maxRunCycleAdjustment: 0 })).statusCode, 400);
  assert.equal((await put(settings, { maxRunCycleAdjustment: 'lots' })).statusCode, 400);

  const { config } = await currentSettings(t.db);
  assert.equal(config.signupRunCycles, 2);
  assert.equal(config.maxRunCycleAdjustment, 50);
  await patch({ signupRunCycles: 1, maxRunCycleAdjustment: 300 });
});

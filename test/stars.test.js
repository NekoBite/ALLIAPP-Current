import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { adjustStars } from '../src/services/stars.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const starsOf = async (id) => Number((await t.db.query('SELECT stars FROM users WHERE id = ?', [id]))[0][0].stars);
const cyclesOf = async (id) => Number((await t.db.query('SELECT run_cycles FROM users WHERE id = ?', [id]))[0][0].run_cycles);
const idOf = async (email) => (await t.db.query('SELECT id FROM users WHERE email = ?', [email]))[0][0].id;
const entries = async (id) => (await t.db.query('SELECT * FROM star_entries WHERE user_id = ? ORDER BY id', [id]))[0];
async function adminWith(email, permissions) {
  await makeUser(t, { email, username: email.split('@')[0] });
  return (await staffLogin(t, email, { permissions })).cookie;
}
const post = (cookie, id, body) => req('POST', `/api/admin/members/${id}/stars`, cookie, body);

test('migrated defaults: 1 USD reference value per star, at most 100 stars per manual change; members start at 0', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.starValue, '1');
  assert.equal(config.maxStarAdjustment, 100);
  assert.equal((await req('GET', '/api/public/info')).json().starValue, '1');

  const { cookie } = await login(t, 'newbie@x.com');
  const me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.stars, 0);
  assert.equal(me.starValue, '1');
  assert.deepEqual((await req('GET', '/api/me/stars', cookie)).json(), []);
});

test('only staff who hold members.stars can change stars; run-cycle permission does not grant it', async () => {
  const member = await makeUser(t, { email: 'target@x.com', username: 'target' });
  const without = await adminWith('nope@x.com', ['members.view', 'members.manage']);
  const cyclesOnly = await adminWith('cycles@x.com', ['members.view', 'members.run_cycles']);
  const withPerm = await adminWith('yes@x.com', ['members.view', 'members.stars']);

  const me = (await req('GET', '/api/admin/me', withPerm)).json();
  assert.ok(me.permissions.includes('members.stars'));
  assert.ok('members.stars' in me.permissionLabels);

  for (const c of [without, cyclesOnly, undefined]) {
    assert.ok([401, 403].includes((await post(c, member, { change: 5, reason: 'x' })).statusCode));
  }
  const { cookie: memberCookie } = await login(t, 'target@x.com');
  assert.equal((await post(memberCookie, member, { change: 5, reason: 'x' })).statusCode, 403);
  assert.equal(await starsOf(member), 0);

  const ok = await post(withPerm, member, { change: 5, reason: 'Promotion reward', note: 'Bonus' });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual([ok.json().before, ok.json().after], [0, 5]);

  await adminWith('sup@x.com', null);
  await t.db.query("UPDATE users SET role = 'superadmin', permissions = NULL WHERE email = 'sup@x.com'");
  const { cookie: supCookie } = await login(t, 'sup@x.com');
  assert.equal((await post(supCookie, member, { change: -2, reason: 'Correction' })).statusCode, 200);
  assert.equal(await starsOf(member), 3);
});

test('a change is recorded with who, why and the member note; audited; the member never sees the reason', async () => {
  const member = await makeUser(t, { email: 'rec@x.com', username: 'recorded' });
  const staffEmail = 'recorder@x.com';
  const cookie = await adminWith(staffEmail, ['members.view', 'members.stars']);
  const staffId = await idOf(staffEmail);
  await post(cookie, member, { change: 10, reason: 'Internal: week 46 reward', note: 'Bonus from the ALLI APP team' });
  await post(cookie, member, { change: -4, reason: 'Internal: duplicate' });

  const rows = await entries(member);
  assert.deepEqual(rows.map((r) => [r.kind, r.amount, r.balance_after]), [['admin_adjustment', 10, 10], ['admin_adjustment', -4, 6]]);
  assert.equal(Number(rows[0].actor_id), staffId);
  assert.equal(rows[0].reason, 'Internal: week 46 reward');
  assert.equal(rows[1].note, null);

  const [[a]] = await t.db.query("SELECT actor_id, details FROM audit_log WHERE action = 'member.adjust_stars' ORDER BY id DESC LIMIT 1");
  assert.equal(Number(a.actor_id), staffId);
  const d = typeof a.details === 'string' ? JSON.parse(a.details) : a.details;
  assert.deepEqual([d.userId, d.change, d.before, d.after, d.reason], [member, -4, 10, 6, 'Internal: duplicate']);

  const detail = (await req('GET', `/api/admin/members/${member}`, cookie)).json();
  assert.equal(detail.member.stars, 6);
  assert.deepEqual(detail.starEntries.map((e) => e.amount), [-4, 10]);
  assert.equal(detail.starEntries[1].reason, 'Internal: week 46 reward');
  assert.equal(detail.starEntries[1].actor, staffEmail);

  const { cookie: mc } = await login(t, 'rec@x.com');
  const mine = (await req('GET', '/api/me/stars', mc)).json();
  assert.deepEqual(mine.map((e) => [e.amount, e.balanceAfter, e.note]), [[-4, 6, null], [10, 10, 'Bonus from the ALLI APP team']]);
  assert.equal(JSON.stringify(mine).includes('Internal'), false);
  assert.equal(JSON.stringify(mine).includes(staffEmail), false);
  assert.equal((await req('GET', '/api/me', mc)).json().stars, 6);
});

test('bad input is refused: zero, fractions, text, no reason, over the limit, or below zero', async () => {
  const member = await makeUser(t, { email: 'bad@x.com', username: 'badinput' });
  const cookie = await adminWith('strict@x.com', ['members.stars']);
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
  await bad({ change: 101, reason: 'x' }, /at most 100/);
  await bad({ change: -101, reason: 'x' }, /at most 100/);
  await bad({ change: -1, reason: 'x' }, /only has 0 stars/);
  assert.equal(await starsOf(member), 0);
  assert.equal((await entries(member)).length, 0);
  assert.equal((await post(cookie, 999999, { change: 1, reason: 'x' })).statusCode, 404);

  assert.equal((await post(cookie, member, { change: 100, reason: 'the limit itself is allowed' })).statusCode, 200);
  assert.equal((await post(cookie, member, { change: -100, reason: 'back to zero' })).statusCode, 200);
  assert.equal(await starsOf(member), 0);
});

test('the per-change limit is a setting', async () => {
  const member = await makeUser(t, { email: 'lim@x.com', username: 'limited' });
  const cookie = await adminWith('limiter@x.com', ['members.stars']);
  await patch({ maxStarAdjustment: 10 });
  assert.equal((await post(cookie, member, { change: 11, reason: 'x' })).statusCode, 400);
  assert.equal((await post(cookie, member, { change: 10, reason: 'x' })).statusCode, 200);
  await patch({ maxStarAdjustment: 100 });
});

test('"set to" sends the count the admin saw; if it moved meanwhile the change is refused, not overwritten', async () => {
  const member = await makeUser(t, { email: 'race@x.com', username: 'racer' });
  const cookie = await adminWith('careful@x.com', ['members.stars']);
  await post(cookie, member, { change: 3, reason: 'seed' });
  await post(cookie, member, { change: 30, reason: 'someone else adds 30 meanwhile' });
  const stale = await post(cookie, member, { change: 2, expected: 3, reason: 'set to 5' });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error, /now 33/);
  assert.equal(await starsOf(member), 33);
  assert.equal((await post(cookie, member, { change: 2, reason: 'add two' })).statusCode, 200);
  assert.equal((await post(cookie, member, { change: -30, expected: 35, reason: 'set to 5' })).statusCode, 200);
  assert.equal(await starsOf(member), 5);
});

test('stars are not money and not run cycles: no balance, ledger, purchase, commission or run-cycle change', async () => {
  const sponsor = await makeUser(t, { email: 'msp@x.com', username: 'moneysp', activeDays: 30 });
  const member = await makeUser(t, { email: 'mm@x.com', username: 'moneym', sponsorId: sponsor, balance: '7' });
  const cookie = await adminWith('moneyless@x.com', ['members.stars']);
  const snap = async () => JSON.stringify([
    await balance(t, sponsor), await balance(t, member), await cyclesOf(member),
    (await t.db.query('SELECT COUNT(*) AS n FROM ledger_entries'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM purchases'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM commissions'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM run_cycle_entries'))[0][0].n,
  ]);
  const before = await snap();
  await post(cookie, member, { change: 50, reason: 'gift' });
  await post(cookie, member, { change: -20, reason: 'gift reversed' });
  assert.equal(await snap(), before);
  assert.equal(await starsOf(member), 30);
});

test('simultaneous changes all land and the running totals are consistent', async () => {
  const member = await makeUser(t, { email: 'conc@x.com', username: 'concurrent' });
  const actor = { id: await idOf('conc@x.com') };
  await Promise.all(Array.from({ length: 12 }, (_, i) => adjustStars(t.ctx, actor, { userId: member, change: 1, reason: `n${i}` })));
  assert.equal(await starsOf(member), 12);
  const rows = await entries(member);
  assert.deepEqual(rows.map((r) => r.balance_after), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.equal(rows.reduce((s, r) => s + r.amount, 0), await starsOf(member));
});

test('settings: both star settings need the settings permission, and bad values are refused', async () => {
  const commission = await adminWith('commer@x.com', ['commission.edit']);
  const settings = await adminWith('setter@x.com', ['settings.edit']);
  const put = (cookie, config) => req('PUT', '/api/admin/settings', cookie, { config });

  assert.equal((await put(settings, { starValue: '2', maxStarAdjustment: 50 })).statusCode, 200);
  assert.equal((await put(commission, { starValue: '3' })).statusCode, 403);
  assert.equal((await put(commission, { maxStarAdjustment: 60 })).statusCode, 403);
  assert.equal((await put(settings, { starValue: '-1' })).statusCode, 400);
  assert.equal((await put(settings, { starValue: 'lots' })).statusCode, 400);
  assert.equal((await put(settings, { maxStarAdjustment: 0 })).statusCode, 400);
  assert.equal((await put(settings, { maxStarAdjustment: 1.5 })).statusCode, 400);

  assert.equal((await req('GET', '/api/public/info')).json().starValue, '2');
  assert.equal((await put(settings, { starValue: '0' })).statusCode, 200); // 0 hides it
  assert.equal((await req('GET', '/api/public/info')).json().starValue, '0');
  await patch({ starValue: '1', maxStarAdjustment: 100 });
});

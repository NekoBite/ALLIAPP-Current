import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { buildApp } from '../src/app.js';
import { saveSettings, currentSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
async function patchSettings(patch) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...patch } });
}

test('back office needs a staff account; the emailed code alone signs staff in', async () => {
  await makeUser(t, { email: 'member@x.com', username: 'member1' });
  const { cookie: memberCookie } = await login(t, 'member@x.com');
  assert.equal((await req('GET', '/api/admin/me', memberCookie)).statusCode, 403);
  assert.equal((await req('GET', '/api/admin/members', memberCookie)).statusCode, 403);
  assert.equal((await req('GET', '/api/admin/members')).statusCode, 401);

  await makeUser(t, { email: 'new.staff@x.com', username: 'newstaff' });
  await t.db.query("UPDATE users SET role = 'admin', permissions = JSON_ARRAY('members.view') WHERE email = 'new.staff@x.com'");
  const { cookie } = await login(t, 'new.staff@x.com');
  const me = (await req('GET', '/api/admin/me', cookie)).json();
  assert.equal(me.email, 'new.staff@x.com');
  assert.equal('has2fa' in me || 'twoFactorOff' in me, false);
  assert.equal((await req('GET', '/api/admin/members', cookie)).statusCode, 200);

  // Staff sign-ins are audited; the 2FA endpoints are gone.
  const [[a]] = await t.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'staff.signin'");
  assert.ok(a.n >= 1);
  assert.equal((await req('POST', '/api/admin/2fa/setup', cookie)).statusCode, 404);
  assert.equal((await req('POST', '/api/admin/2fa/verify', cookie, { code: '123456' })).statusCode, 404);
});

test('permissions are enforced per area', async () => {
  await makeUser(t, { email: 'viewer@x.com', username: 'viewer' });
  const { cookie } = await staffLogin(t, 'viewer@x.com', { permissions: ['members.view'] });
  assert.equal((await req('GET', '/api/admin/members', cookie)).statusCode, 200);
  for (const [m, u] of [['GET', '/api/admin/dashboard'], ['GET', '/api/admin/commissions'], ['GET', '/api/admin/audit'],
    ['GET', '/api/admin/wallet'], ['GET', '/api/admin/staff'], ['POST', '/api/admin/members/1/suspend']]) {
    assert.equal((await req(m, u, cookie, {})).statusCode, 403, `${m} ${u}`);
  }
  const { config } = await currentSettings(t.db);
  const r = await req('PUT', '/api/admin/settings', cookie, { config: { maintenanceMode: !config.maintenanceMode } });
  assert.equal(r.statusCode, 403);

  // settings.edit alone can toggle system switches but not prices or commissions.
  await makeUser(t, { email: 'ops2@x.com', username: 'ops2' });
  const { cookie: ops } = await staffLogin(t, 'ops2@x.com', { permissions: ['settings.edit'] });
  assert.equal((await req('PUT', '/api/admin/settings', ops, { config: { withdrawalsEnabled: true } })).statusCode, 200);
  assert.equal((await req('PUT', '/api/admin/settings', ops, { config: { membershipPrice: '30' } })).statusCode, 403);
  assert.equal((await currentSettings(t.db)).config.membershipPrice, '25');
});

test('maintenance mode closes the member API but not sign-in, status or staff', async () => {
  await patchSettings({ maintenanceMode: true, maintenanceMessage: 'Back at 6pm' });
  const { cookie } = await login(t, 'member@x.com');
  const r = await req('GET', '/api/me', cookie);
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'Back at 6pm');
  assert.deepEqual((await req('GET', '/api/status')).json(), { maintenance: true, message: 'Back at 6pm', referralRequired: false });
  const { cookie: staff } = await staffLogin(t, 'viewer@x.com', { permissions: ['members.view'] });
  assert.equal((await req('GET', '/api/me', staff)).statusCode, 200);
  await patchSettings({ maintenanceMode: false });
  assert.equal((await req('GET', '/api/me', cookie)).statusCode, 200);
});

test('invite-only sign-up: no account without a valid invite, and the code still works with one', async () => {
  await patchSettings({ referralRequired: true });
  const email = 'invited@x.com';
  await req('POST', '/api/auth/request-code', null, { email });
  const code = t.sent.at(-1).subject.match(/(\d{6})/)[1];
  let r = await req('POST', '/api/auth/verify', null, { email, code });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /invitation only/);
  r = await req('POST', '/api/auth/verify', null, { email, code, ref: 'nobody_here' });
  assert.equal(r.statusCode, 400);
  r = await req('POST', '/api/auth/verify', null, { email, code, ref: 'member1' });
  assert.equal(r.statusCode, 200, r.body);
  // Existing members can still sign in without a link.
  await login(t, 'member@x.com');
  await patchSettings({ referralRequired: false });
});

test('suspending signs the member out everywhere and blocks sign-in; restoring lets them back', async () => {
  const id = await makeUser(t, { email: 'bad@x.com', username: 'bad_actor' });
  const { cookie: memberCookie } = await login(t, 'bad@x.com');
  await makeUser(t, { email: 'mgr@x.com', username: 'mgr' });
  const { cookie } = await staffLogin(t, 'mgr@x.com');
  assert.equal((await req('POST', `/api/admin/members/${id}/suspend`, cookie, {})).statusCode, 400, 'reason required');
  assert.equal((await req('POST', `/api/admin/members/${id}/suspend`, cookie, { reason: 'Multiple accounts' })).statusCode, 200);
  assert.equal((await req('GET', '/api/me', memberCookie)).statusCode, 401);
  await assert.rejects(login(t, 'bad@x.com'), /suspended/);
  const list = (await req('GET', '/api/admin/members?status=suspended', cookie)).json();
  assert.ok(list.rows.some((m) => m.id === id));
  assert.equal((await req('POST', `/api/admin/members/${id}/restore`, cookie)).statusCode, 200);
  await login(t, 'bad@x.com');
});

test('balance adjustment: superadmin + reason only, and it goes through the ledger', async () => {
  const id = await makeUser(t, { email: 'adj@x.com', username: 'adjme', balance: '10' });
  await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  const { cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
  const { cookie: admin } = await staffLogin(t, 'mgr@x.com');
  assert.equal((await req('POST', `/api/admin/members/${id}/adjust`, admin, { amount: '5', reason: 'x' })).statusCode, 403);
  assert.equal((await req('POST', `/api/admin/members/${id}/adjust`, cookie, { amount: '5', reason: '' })).statusCode, 400);
  assert.equal((await req('POST', `/api/admin/members/${id}/adjust`, cookie, { amount: '-2.5', reason: 'Legacy balance correction' })).statusCode, 200);
  assert.equal(await balance(t, id), '7.500000000000000000');
  assert.equal((await req('POST', `/api/admin/members/${id}/adjust`, cookie, { amount: '-100', reason: 'too much' })).statusCode, 402);
  const detail = (await req('GET', `/api/admin/members/${id}`, cookie)).json();
  assert.equal(detail.ledger[0].kind, 'adjustment');
});

test('staff management: add by email, edit permissions, last-superadmin and self guards', async () => {
  const { cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
  let r = await req('POST', '/api/admin/staff', cookie, { email: 'Jeab@Example.com', name: 'Jeab', role: 'admin', permissions: ['members.view', 'withdrawals.process'] });
  assert.equal(r.statusCode, 200, r.body);
  const newId = r.json().id;
  assert.equal((await req('POST', '/api/admin/staff', cookie, { email: 'x@x.com', permissions: ['god.mode'] })).statusCode, 400);

  r = await req('PATCH', `/api/admin/staff/${newId}`, cookie, { permissions: ['members.view'] });
  assert.equal(r.statusCode, 200);
  const staff = (await req('GET', '/api/admin/staff', cookie)).json().staff;
  assert.deepEqual(staff.find((s) => s.id === newId).permissions, ['members.view']);

  const [[me]] = await t.db.query("SELECT id FROM users WHERE email = 'boss@x.com'");
  assert.equal((await req('PATCH', `/api/admin/staff/${me.id}`, cookie, { role: 'admin' })).statusCode, 400, 'no self-demotion');

  // The last superadmin cannot be demoted or suspended (by another superadmin either).
  await makeUser(t, { email: 'boss2@x.com', username: 'boss2' });
  const { cookie: boss2 } = await staffLogin(t, 'boss2@x.com', { role: 'superadmin' });
  assert.equal((await req('PATCH', `/api/admin/staff/${me.id}`, boss2, { role: 'admin' })).statusCode, 200, 'fine while boss2 remains');
  const [[b2]] = await t.db.query("SELECT id FROM users WHERE email = 'boss2@x.com'");
  await t.db.query("UPDATE users SET role = 'superadmin', permissions = NULL WHERE id = ?", [me.id]);
  await t.db.query("UPDATE users SET role = 'admin', permissions = JSON_ARRAY() WHERE role = 'superadmin' AND id NOT IN (?, ?)", [me.id, b2.id]);
  await t.db.query("UPDATE users SET role = 'admin' WHERE id = ?", [b2.id]);
  const { cookie: bossAgain } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
  assert.equal((await req('POST', `/api/admin/staff/${me.id}/suspend`, bossAgain, { reason: 'x' })).statusCode, 400, 'no self-suspend');

  // A non-superadmin cannot reach staff management at all.
  const { cookie: admin } = await staffLogin(t, 'mgr@x.com');
  assert.equal((await req('POST', '/api/admin/staff', admin, { email: 'evil@x.com', role: 'superadmin' })).statusCode, 403);
});

test('audit log lists and exports CSV with formula cells neutralised', async () => {
  const { cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
  const list = (await req('GET', '/api/admin/audit?action=staff', cookie)).json();
  assert.ok(list.rows.some((r) => r.action === 'staff.add'));
  await t.db.query("INSERT INTO audit_log (actor_id, action, details) VALUES (NULL, '=HYPERLINK(\"http://evil\")', NULL)");
  const csv = await req('GET', '/api/admin/audit.csv', cookie);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.ok(csv.body.includes(`"'=HYPERLINK(""http://evil"")"`), 'formula escaped');
});

test('dashboard: revenue, commissions and net for the period', async () => {
  await patchSettings({ commissionLevels: [{ type: 'percent', value: '20' }, { type: 'percent', value: '10' }] });
  const s = await makeUser(t, { email: 'dash-s@x.com', username: 'dash_s', activeDays: 30 });
  const b = await makeUser(t, { email: 'dash-b@x.com', username: 'dash_b', sponsorId: s, balance: '25' });
  await buyMembership(t.db, { userId: b });
  const { cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
  const d = (await req('GET', '/api/admin/dashboard', cookie)).json();
  assert.equal(Number(d.period.revenue), 25);
  assert.equal(Number(d.period.commissions), 5);
  assert.equal(d.period.net, '20');
  assert.equal(d.daily.length, 1);
});

test('with ADMIN_HOST set, the back office answers only on that host', async () => {
  const ctx = { ...t.ctx, cfg: { ...t.cfg, adminHost: 'admin.allicoin.io' } };
  const app = await buildApp(ctx, { logger: false });
  try {
    const { cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' });
    const on = (host, url) => app.inject({ method: 'GET', url, headers: { host, cookie } });
    assert.equal((await on('allirun.allicoin.io', '/api/admin/me')).statusCode, 404);
    assert.equal((await on('allirun.allicoin.io', '/admin/')).statusCode, 404);
    assert.equal((await on('admin.allicoin.io', '/api/admin/me')).statusCode, 200);
    assert.equal((await on('admin.allicoin.io', '/admin/')).statusCode, 200);
    assert.equal((await on('admin.allicoin.io', '/')).statusCode, 302);
    assert.equal((await on('admin.allicoin.io', '/api/me')).statusCode, 404, 'member API not on the admin host');
    // The back office's shared files load on its host (without rank.js the member panel could not open)...
    for (const asset of ['/rank.js', '/logo.svg', '/img/rank/level-1.png', '/img/rank/level-10.png']) {
      assert.equal((await on('admin.allicoin.io', asset)).statusCode, 200, `${asset} on the admin host`);
    }
    // ...and nothing else of the member site does.
    for (const other of ['/classic', '/img/figure-a.png', '/theme.css', '/run', '/img/rank/../figure-a.png']) {
      assert.equal((await on('admin.allicoin.io', other)).statusCode, 404, `${other} stays off the admin host`);
    }
    assert.equal((await on('allirun.allicoin.io', '/api/me')).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('the members list names a sponsor without a username by their email, and the upline does too', async () => {
  const sponsor = await makeUser(t, { email: 'nameless.sponsor@x.com' }); // no username yet
  const member = await makeUser(t, { email: 'under.nameless@x.com', username: 'undernameless', sponsorId: sponsor });
  const lone = await makeUser(t, { email: 'no.sponsor.at.all@x.com', username: 'nosponsoratall' });
  await makeUser(t, { email: 'sponsor.viewer@x.com', username: 'sponsorviewer' });
  const { cookie } = await staffLogin(t, 'sponsor.viewer@x.com', { permissions: ['members.view'] });
  const rows = (await req('GET', '/api/admin/members?q=nameless', cookie)).json().rows;
  const row = rows.find((r) => Number(r.id) === member);
  assert.equal(row.sponsor, null);
  assert.equal(row.sponsor_email, 'nameless.sponsor@x.com');
  const loneRow = (await req('GET', '/api/admin/members?q=no.sponsor.at.all', cookie)).json().rows.find((r) => Number(r.id) === lone);
  assert.equal(loneRow.sponsor_email, null, 'no sponsor at all');
  const d = (await req('GET', `/api/admin/members/${member}`, cookie)).json();
  assert.equal(d.upline[0].email, 'nameless.sponsor@x.com');
});

test('seasonal theme: staff with the settings permission choose it, and the public endpoints report it', async () => {
  await makeUser(t, { email: 'season@x.com', username: 'seasonops' });
  const { cookie: viewer } = await staffLogin(t, 'viewer@x.com', { permissions: ['members.view'] });
  const { cookie: ops } = await staffLogin(t, 'season@x.com', { permissions: ['settings.edit'] });

  const page = (await req('GET', '/api/admin/season', viewer)).json();
  assert.equal(page.setting.siteSeason, 'auto');
  assert.equal(page.themes.length, 13);
  for (const theme of page.themes) {
    assert.ok(theme.name && theme.text.greeting && theme.text.message, theme.id);
    assert.ok(theme.dates.length <= 2 && theme.dates.every((d) => d.from <= d.to && !d.custom), theme.id);
  }
  assert.equal((await req('PUT', '/api/admin/settings', viewer, { config: { siteSeason: 'off' } })).statusCode, 403);

  assert.equal((await req('PUT', '/api/admin/settings', ops, { config: { siteSeason: 'easter', siteSeasonUntil: '2099-01-31', siteSeasonsOff: ['fall', 'summer'] } })).statusCode, 200);
  const info = (await req('GET', '/api/public/info')).json();
  assert.deepEqual(info.season, { mode: 'easter', skip: ['summer', 'fall'], active: 'easter' });
  const open = await req('GET', '/api/public/season');
  assert.equal(open.headers['access-control-allow-origin'], '*');
  assert.equal(open.json().active, 'easter');

  // A chosen theme whose end date has passed goes back to the calendar.
  await patchSettings({ siteSeasonUntil: '2000-01-01' });
  assert.equal((await req('GET', '/api/public/season')).json().mode, 'auto');

  for (const bad of [
    { siteSeason: 'diwali' }, { siteSeasonsOff: ['nope'] }, { siteSeason: 'easter', siteSeasonUntil: '31/01/2099' },
    { siteSeasonDates: { easter: { 2027: { from: '2027-04-02', to: '2027-04-01' } } } }, { siteSeasonDates: { diwali: {} } }, { siteSeasonDates: null, siteSeasonMessages: 'x' },
    { siteSeasonMessages: { easter: { greeting: 'x'.repeat(41) } } }, { siteSeasonMessages: { easter: { title: 'x' } } },
  ]) {
    assert.equal((await req('PUT', '/api/admin/settings', ops, { config: bad })).statusCode, 400, JSON.stringify(bad));
  }
  // Automatic and Off clear the end date.
  await req('PUT', '/api/admin/settings', ops, { config: { siteSeason: 'off', siteSeasonUntil: '2099-01-31' } });
  assert.equal((await currentSettings(t.db)).config.siteSeasonUntil, '');
  await patchSettings({ siteSeason: 'auto', siteSeasonsOff: [] });
});

test('seasonal theme: staff pick a theme\'s dates and edit its words, and both reach visitors until they are reset', async () => {
  await makeUser(t, { email: 'season2@x.com', username: 'seasonops2' });
  const { cookie } = await staffLogin(t, 'season2@x.com', { permissions: ['settings.edit'] });
  const put = (config) => req('PUT', '/api/admin/settings', cookie, { config });
  const visitors = async () => (await req('GET', '/api/public/season')).json();
  const today = new Date().toISOString().slice(0, 10);
  const year = today.slice(0, 4);
  const normal = await visitors();
  assert.equal('dates' in normal || 'messages' in normal, false);

  // New Year comes first in the priority order, so picked dates around today always show it.
  const dates = { newyear: { [year]: { from: today, to: today } } };
  assert.equal((await put({ siteSeasonDates: dates, siteSeasonMessages: { newyear: { greeting: '  Sawasdee   Pi Mai ', message: '' } } })).statusCode, 200);
  const now = await visitors();
  assert.equal(now.active, 'newyear');
  assert.deepEqual(now.dates, dates);
  assert.deepEqual(now.messages, { newyear: { greeting: 'Sawasdee Pi Mai' } });
  assert.deepEqual((await req('GET', '/api/public/info')).json().season, now);

  const themes = (await req('GET', '/api/admin/season', cookie)).json().themes;
  const row = themes.find((x) => x.id === 'newyear').dates.find((d) => String(d.year) === year);
  assert.deepEqual([row.from, row.to, row.custom], [today, today, true]);
  assert.equal(row.presetFrom, `${year}-12-27`);
  assert.ok(themes.some((x) => x.dates.some((d) => d.hiddenBy.some((h) => h.id === 'newyear'))), 'says which theme it hides');

  assert.equal((await put({ siteSeasonDates: {}, siteSeasonMessages: {} })).statusCode, 200);
  assert.deepEqual(await visitors(), normal);
});

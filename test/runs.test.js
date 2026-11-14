import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import { adjustRunCycles } from '../src/services/runcycles.js';
import { startRun } from '../src/services/runs.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload, headers = {}) => t.app.inject({ method, url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const cyclesOf = async (id) => Number((await t.db.query('SELECT run_cycles FROM users WHERE id = ?', [id]))[0][0].run_cycles);
const idOf = async (email) => (await t.db.query('SELECT id FROM users WHERE email = ?', [email]))[0][0].id;
const entries = async (id) => (await t.db.query('SELECT * FROM run_cycle_entries WHERE user_id = ? ORDER BY id', [id]))[0];
const runs = async (id) => (await t.db.query('SELECT * FROM runs WHERE user_id = ? ORDER BY id', [id]))[0];
const startWeb = (cookie, headers) => req('POST', '/api/me/runs', cookie, { source: 'web' }, headers);

test('migrated defaults: the test run button is on, and /api/me tells the page about it and about commission', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.webTestRun, true);
  const { cookie } = await login(t, 'fresh@x.com');
  const me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.webTestRun, true);
  assert.equal(me.commissionNeedsMembership, true);
  assert.equal(me.runCycles, 1); // the free sign-up cycle
});

test('one-time top-up (part of the migration): existing non-staff accounts with no cycles and no history get one; nobody else', async () => {
  const sql = (await readFile(new URL('../migrations/010_runs.sql', import.meta.url), 'utf8')).split('-- ===== one-time top-up =====')[1];
  assert.ok(sql && sql.includes('_trial_topup'), 'the top-up section is in the migration');

  const plain = await makeUser(t, { email: 'old-plain@x.com', username: 'oldplain' });                 // never got anything
  const granted = (await login(t, 'old-granted@x.com'), await idOf('old-granted@x.com'));              // has the sign-up cycle (and history)
  const staff = await makeUser(t, { email: 'old-staff@x.com', username: 'oldstaff' });
  await t.db.query("UPDATE users SET role = 'admin', permissions = JSON_ARRAY() WHERE id = ?", [staff]);
  const buyer = await makeUser(t, { email: 'old-buyer@x.com', username: 'oldbuyer', balance: '25' });
  await buyMembership(t.db, { userId: buyer });                                                         // 30 cycles
  const adjusted = await makeUser(t, { email: 'old-adj@x.com', username: 'oldadj' });
  const boss = { id: await makeUser(t, { email: 'old-boss@x.com', username: 'oldboss' }) };
  await adjustRunCycles(t.ctx, boss, { userId: adjusted, change: 2, reason: 'x' });
  await adjustRunCycles(t.ctx, boss, { userId: adjusted, change: -2, reason: 'x' });                    // 0 cycles, but it has history

  const conn = await mysql.createConnection({ ...t.cfg.db, multipleStatements: true });
  try {
    await conn.query(sql);
    assert.equal(await cyclesOf(plain), 1, 'a plain existing account gets one');
    const [e] = await entries(plain);
    assert.deepEqual([e.kind, e.amount, e.balance_after, e.grant_key], ['trial_topup', 1, 1, 'trial_topup']);
    assert.equal(await cyclesOf(granted), 1, 'already had one: unchanged');
    assert.equal(await cyclesOf(staff), 0, 'staff are not topped up');
    assert.equal(await cyclesOf(buyer), 30, 'a buyer is unchanged');
    assert.equal(await cyclesOf(adjusted), 0, 'an account staff took to zero is left alone');
    await conn.query(sql); // running it again changes nothing
    assert.equal(await cyclesOf(plain), 1);
    assert.equal((await entries(plain)).length, 1);
  } finally { await conn.end(); }
});

test('a member without a membership can start a test run with their free cycle; it uses the cycle and is recorded as a test', async () => {
  const { cookie } = await login(t, 'tester@x.com');
  const id = await idOf('tester@x.com');
  assert.equal(await cyclesOf(id), 1);
  const r = await startWeb(cookie);
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.deepEqual([body.runCycles, body.membershipActive, body.test, body.repeated], [0, false, true, false]);
  assert.equal(await cyclesOf(id), 0);

  const [run] = await runs(id);
  assert.deepEqual([run.source, run.membership_active], ['web', 0]);
  const rows = await entries(id);
  assert.deepEqual(rows.map((e) => [e.kind, e.amount, e.balance_after]), [['signup', 1, 1], ['run', -1, 0]]);
  assert.equal(Number(rows[1].run_id), Number(run.id));

  const hist = (await req('GET', '/api/me/run-cycles', cookie)).json();
  assert.deepEqual(hist.map((h) => [h.kind, h.amount, h.test]), [['run', -1, true], ['signup', 1, false]]);

  const again = await startWeb(cookie);
  assert.equal(again.statusCode, 402);
  assert.match(again.json().error, /no run cycles left.*Activate a membership/);
  assert.equal(await cyclesOf(id), 0); // not negative
});

test('a member with an active membership runs in the app; the website test button is refused so a paid cycle is never wasted', async () => {
  const id = await makeUser(t, { email: 'paid@x.com', username: 'paid', balance: '25' });
  await buyMembership(t.db, { userId: id });
  const { cookie } = await login(t, 'paid@x.com');
  const web = await startWeb(cookie);
  assert.equal(web.statusCode, 403);
  assert.match(web.json().error, /without a membership/);
  assert.equal(await cyclesOf(id), 30);
  assert.equal((await runs(id)).length, 0);

  const app = await req('POST', '/api/me/runs', cookie, { source: 'app' });
  assert.equal(app.statusCode, 200);
  assert.deepEqual([app.json().runCycles, app.json().membershipActive, app.json().test], [29, true, false]);
  const noBody = await req('POST', '/api/me/runs', cookie); // source defaults to the app
  assert.equal(noBody.statusCode, 200);
  assert.equal(await cyclesOf(id), 28);
  assert.deepEqual((await runs(id)).map((r) => [r.source, r.membership_active]), [['app', 1], ['app', 1]]);
  const hist = (await req('GET', '/api/me/run-cycles', cookie)).json();
  assert.equal(hist[0].test, false);
});

test('a non-member can also run through the app endpoint with a cycle left; the message differs when a member runs out', async () => {
  const id = await makeUser(t, { email: 'appuser@x.com', username: 'appuser' });
  await t.db.query('UPDATE users SET run_cycles = 1 WHERE id = ?', [id]);
  const { cookie } = await login(t, 'appuser@x.com');
  assert.equal((await req('POST', '/api/me/runs', cookie, { source: 'app' })).statusCode, 200);

  const m = await makeUser(t, { email: 'lapsed@x.com', username: 'lapsed', activeDays: 5 });
  const { cookie: mc } = await login(t, 'lapsed@x.com');
  await t.db.query('UPDATE users SET run_cycles = 0 WHERE id = ?', [m]);
  const out = await req('POST', '/api/me/runs', mc, { source: 'app' });
  assert.equal(out.statusCode, 402);
  assert.match(out.json().error, /Buy extra run cycles or renew/);
});

test('a retried request with the same Idempotency-Key uses one cycle, a new key uses another', async () => {
  const id = await makeUser(t, { email: 'retry@x.com', username: 'retry' });
  await t.db.query('UPDATE users SET run_cycles = 3 WHERE id = ?', [id]);
  const { cookie } = await login(t, 'retry@x.com');
  const a = await req('POST', '/api/me/runs', cookie, { source: 'app' }, { 'idempotency-key': 'k-1' });
  const b = await req('POST', '/api/me/runs', cookie, { source: 'app' }, { 'idempotency-key': 'k-1' });
  assert.equal(a.json().repeated, false);
  assert.equal(b.json().repeated, true);
  assert.equal(b.json().runId, a.json().runId);
  assert.equal(await cyclesOf(id), 2);
  assert.equal((await runs(id)).length, 1);
  await req('POST', '/api/me/runs', cookie, { source: 'app' }, { 'idempotency-key': 'k-2' });
  assert.equal(await cyclesOf(id), 1);
  // the same key still answers once the cycles are gone: it is a repeat, not a new run
  await req('POST', '/api/me/runs', cookie, { source: 'app' });
  assert.equal(await cyclesOf(id), 0);
  const c = await req('POST', '/api/me/runs', cookie, { source: 'app' }, { 'idempotency-key': 'k-1' });
  assert.equal(c.statusCode, 200);
  assert.equal(c.json().repeated, true);
});

test('simultaneous starts never use more cycles than the member has', async () => {
  const id = await makeUser(t, { email: 'race@x.com', username: 'racer' });
  await t.db.query('UPDATE users SET run_cycles = 3 WHERE id = ?', [id]);
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => startRun(t.ctx, id, { source: 'app' })));
  const ok = results.filter((r) => r.status === 'fulfilled');
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 3);
  assert.equal(refused.length, 7);
  assert.ok(refused.every((r) => r.reason.statusCode === 402));
  assert.equal(await cyclesOf(id), 0);
  assert.deepEqual((await entries(id)).map((e) => e.balance_after).sort(), [0, 1, 2]);
  assert.equal((await runs(id)).length, 3);
});

test('sign-in is needed, and the source must be app or web', async () => {
  assert.equal((await req('POST', '/api/me/runs', undefined, { source: 'app' })).statusCode, 401);
  const { cookie } = await login(t, 'badsrc@x.com');
  const r = await req('POST', '/api/me/runs', cookie, { source: 'toaster' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /source must be/);
  assert.equal(await cyclesOf(await idOf('badsrc@x.com')), 1);
});

test('the website test run can be switched off in Settings, without touching the app endpoint; only the settings permission may', async () => {
  const id = await makeUser(t, { email: 'switch@x.com', username: 'switchy' });
  await t.db.query('UPDATE users SET run_cycles = 2 WHERE id = ?', [id]);
  const { cookie } = await login(t, 'switch@x.com');
  await makeUser(t, { email: 'setter@x.com', username: 'setter' });
  const setter = (await staffLogin(t, 'setter@x.com', { permissions: ['settings.edit'] })).cookie;
  await makeUser(t, { email: 'commer@x.com', username: 'commer' });
  const commer = (await staffLogin(t, 'commer@x.com', { permissions: ['commission.edit'] })).cookie;
  const put = (c, config) => req('PUT', '/api/admin/settings', c, { config });

  assert.equal((await put(commer, { webTestRun: false })).statusCode, 403);
  assert.equal((await put(setter, { webTestRun: false })).statusCode, 200);
  assert.equal((await req('GET', '/api/me', cookie)).json().webTestRun, false);
  const web = await startWeb(cookie);
  assert.equal(web.statusCode, 403);
  assert.match(web.json().error, /switched off/);
  assert.equal(await cyclesOf(id), 2);
  assert.equal((await req('POST', '/api/me/runs', cookie, { source: 'app' })).statusCode, 200); // the app is unaffected
  await patch({ webTestRun: true });
});

test('starting a run is not money and pays no commission; a sponsor without a membership is still skipped, an active one is paid', async () => {
  await patch({ commissionLevels: [{ type: 'percent', value: '20' }] });
  const idle = await makeUser(t, { email: 'idle@x.com', username: 'idlesp' });            // no membership
  const active = await makeUser(t, { email: 'activesp@x.com', username: 'activesp', activeDays: 30 });
  await t.db.query('UPDATE users SET run_cycles = 1 WHERE id IN (?, ?)', [idle, active]);
  const snap = async () => JSON.stringify([
    (await t.db.query('SELECT COUNT(*) AS n FROM ledger_entries'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM purchases'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM commissions'))[0][0].n,
  ]);
  const before = await snap();
  await startRun(t.ctx, idle, { source: 'web' });          // the non-member runs a test
  await startRun(t.ctx, active, { source: 'app' });
  assert.equal(await snap(), before, 'running creates no ledger entry, purchase or commission');
  assert.equal(await balance(t, idle), '0.000000000000000000');

  const c1 = await makeUser(t, { email: 'child1@x.com', username: 'child1', sponsorId: idle, balance: '25' });
  const c2 = await makeUser(t, { email: 'child2@x.com', username: 'child2', sponsorId: active, balance: '25' });
  await buyMembership(t.db, { userId: c1 });
  await buyMembership(t.db, { userId: c2 });
  assert.equal(await balance(t, idle), '0.000000000000000000', 'the sponsor without a membership earns nothing, even after running');
  assert.equal(await balance(t, active), '5.000000000000000000', 'an active sponsor is paid as before');
});

test('staff see the run in the member detail: where it was started and whether it was a test', async () => {
  const id = await makeUser(t, { email: 'seen@x.com', username: 'seenrun' });
  await t.db.query('UPDATE users SET run_cycles = 1 WHERE id = ?', [id]);
  await startRun(t.ctx, id, { source: 'web' });
  await makeUser(t, { email: 'viewer@x.com', username: 'viewer' });
  const cookie = (await staffLogin(t, 'viewer@x.com', { permissions: ['members.view'] })).cookie;
  const d = (await req('GET', `/api/admin/members/${id}`, cookie)).json();
  const run = d.runCycleEntries[0];
  assert.deepEqual([run.kind, run.amount, run.run_source, run.run_member], ['run', -1, 'web', 0]);
  assert.equal(d.member.run_cycles, 0);
});

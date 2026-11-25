import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import { adjustRunCycles } from '../src/services/runcycles.js';
import { startRun, finishRun, rewardFor } from '../src/services/runs.js';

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
  await buyMembership(t.db, { userId: buyer });                                                         // 30 cycles (Silver)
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

// ============================== step rewards ==============================

const start = (cookie, body = { source: 'app' }, headers = {}) => req('POST', '/api/me/runs', cookie, body, headers);
const checkpoint = (cookie, runId, steps) => req('POST', `/api/me/runs/${runId}/checkpoint`, cookie, { steps });
const finish = (cookie, runId, steps) => req('POST', `/api/me/runs/${runId}/finish`, cookie, steps === undefined ? {} : { steps });
/** Makes the run look `seconds` older, as if the member had been running that long. */
const age = (runId, seconds) => t.db.query('UPDATE runs SET created_at = created_at - INTERVAL ? SECOND WHERE id = ?', [seconds, runId]);
const userRow = async (id) => (await t.db.query('SELECT run_cycles, stars, step_carry, shoe_tier FROM users WHERE id = ?', [id]))[0][0];
async function runner(email, { cycles = 5, tier = 'leather', activeDays = null } = {}) {
  const id = await makeUser(t, { email, username: email.split('@')[0].replace(/[^a-z0-9]/g, ''), activeDays });
  await t.db.query('UPDATE users SET run_cycles = ?, shoe_tier = ? WHERE id = ?', [cycles, tier, id]);
  const { cookie } = await login(t, email);
  return { id, cookie };
}

test('the reward rule: one reward per 200 steps, at most the cycles and the daily limit allow, under 200 steps kept', () => {
  const base = { stepsPerReward: 200, starsPerReward: 1, cycles: 10, dailyStarLimit: 0, starsToday: 0 };
  assert.deepEqual(
    (({ rewards, stars, carry, limitReached }) => ({ rewards, stars, carry, limitReached }))(rewardFor({ ...base, carryStart: 0, credited: 650 })),
    { rewards: 3, stars: 3, carry: 50, limitReached: false },
  );
  assert.equal(rewardFor({ ...base, carryStart: 150, credited: 50 }).rewards, 1, 'saved steps count');
  const out = rewardFor({ ...base, cycles: 2, carryStart: 0, credited: 900 });
  assert.deepEqual([out.rewards, out.carry, out.limitReached, out.limit], [2, 199, true, 'out_of_cycles']);
  const daily = rewardFor({ ...base, starsPerReward: 2, dailyStarLimit: 5, starsToday: 2, carryStart: 0, credited: 1000 });
  assert.deepEqual([daily.rewards, daily.stars, daily.limit], [1, 2, 'daily_limit']);
  assert.equal(rewardFor({ ...base, carryStart: 0, credited: 130 }).stepsToNext, 70);
});

test('starting needs a run cycle but uses none; finishing pays 1 star per 200 steps and saves the leftover steps for the next run', async () => {
  const { id, cookie } = await runner('steps@x.com', { cycles: 5 });
  const s = await start(cookie);
  assert.equal(s.statusCode, 200, s.body);
  const run = s.json();
  assert.deepEqual([run.runCycles, run.stepsPerReward, run.starsPerReward, run.carryStart, run.tier, run.limitReached], [5, 200, 1, 0, 'leather', false]);
  assert.equal((await userRow(id)).run_cycles, 5, 'no cycle used at the start');

  await age(run.runId, 600);
  const f = await finish(cookie, run.runId, 650);
  assert.equal(f.statusCode, 200, f.body);
  assert.deepEqual(
    (({ steps, stepsCredited, rewards, stars, carry, runCycles, totalStars, endReason }) => ({ steps, stepsCredited, rewards, stars, carry, runCycles, totalStars, endReason }))(f.json()),
    { steps: 650, stepsCredited: 650, rewards: 3, stars: 3, carry: 50, runCycles: 2, totalStars: 3, endReason: 'stopped' },
  );
  assert.deepEqual(await userRow(id), { run_cycles: 2, stars: 3, step_carry: 50, shoe_tier: 'leather' });

  const cycles = (await req('GET', '/api/me/run-cycles', cookie)).json();
  assert.deepEqual([cycles[0].kind, cycles[0].amount, cycles[0].balanceAfter], ['reward', -3, 2]);
  const stars = (await req('GET', '/api/me/stars', cookie)).json();
  assert.deepEqual([stars[0].kind, stars[0].amount, stars[0].balanceAfter], ['run', 3, 3]);

  // The 50 saved steps count in the next run: 150 more make a star.
  const next = (await start(cookie)).json();
  assert.equal(next.carryStart, 50);
  assert.equal(next.stepsToNext, 150);
  await age(next.runId, 120);
  const g = (await finish(cookie, next.runId, 150)).json();
  assert.deepEqual([g.rewards, g.stars, g.carry, g.runCycles], [1, 1, 0, 1]);

  const me = (await req('GET', '/api/me', cookie)).json();
  assert.deepEqual([me.runCycles, me.stars, me.rewards.stepCarry, me.rewards.stepsPerReward, me.starsToday, me.activeRun], [1, 4, 0, 200, 4, null]);
});

test('out of run cycles: the checkpoint says stop, and the finish pays only what the cycles allow, keeping under one reward of steps', async () => {
  const { id, cookie } = await runner('outof@x.com', { cycles: 2 });
  const run = (await start(cookie)).json();
  await age(run.runId, 600);
  const c1 = (await checkpoint(cookie, run.runId, 300)).json();
  assert.deepEqual([c1.starsPending, c1.limitReached, c1.stepsToNext, c1.finished], [1, false, 100, false]);
  const c2 = (await checkpoint(cookie, run.runId, 450)).json();
  assert.deepEqual([c2.starsPending, c2.limitReached, c2.limit], [2, true, 'out_of_cycles']);
  const f = (await finish(cookie, run.runId, 900)).json();
  assert.deepEqual([f.rewards, f.stars, f.carry, f.runCycles, f.endReason], [2, 2, 199, 0, 'out_of_cycles']);
  assert.equal((await userRow(id)).step_carry, 199);

  const again = await start(cookie);
  assert.equal(again.statusCode, 402);
  assert.match(again.json().error, /no run cycles left/);
});

test('a checkpoint never lowers the steps, and a finish without steps uses the last checkpoint', async () => {
  const { cookie } = await runner('keep@x.com', { cycles: 5 });
  const run = (await start(cookie)).json();
  await age(run.runId, 600);
  await checkpoint(cookie, run.runId, 420);
  const lower = (await checkpoint(cookie, run.runId, 100)).json();
  assert.equal(lower.steps, 420);
  const f = (await finish(cookie, run.runId)).json();
  assert.deepEqual([f.steps, f.rewards, f.carry], [420, 2, 20]);
});

test('no step limit by default: every counted step is paid, however fast', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.maxStepsPerMinute, 0);
  const { id, cookie } = await runner('fast@x.com', { cycles: 30 });
  const run = (await start(cookie)).json();
  await age(run.runId, 60);
  const f = (await finish(cookie, run.runId, 2000)).json();
  assert.deepEqual([f.steps, f.stepsCredited, f.rewards, f.carry], [2000, 2000, 10, 0]);
  assert.equal((await userRow(id)).run_cycles, 20);
});

test('with a step limit set, steps are credited only as fast as it allows: a faked count pays no more than the time allows', async () => {
  await patch({ maxStepsPerMinute: 240 });
  const { id, cookie } = await runner('cheat@x.com', { cycles: 30 });
  const run = (await start(cookie)).json();
  await age(run.runId, 60); // one minute: at most 240 steps (+ a few seconds of grace)
  const f = (await finish(cookie, run.runId, 50000)).json();
  assert.equal(f.steps, 50000, 'what the device said is kept for staff to see');
  assert.ok(f.stepsCredited >= 240 && f.stepsCredited <= 290, `credited ${f.stepsCredited}`);
  assert.equal(f.rewards, 1);
  assert.equal((await userRow(id)).run_cycles, 29);

  await patch({ maxStepsPerMinute: 0 });
  const r2 = (await start(cookie)).json();
  assert.equal((await checkpoint(cookie, r2.runId, -5)).statusCode, 400);
  assert.equal((await checkpoint(cookie, r2.runId, 1.5)).statusCode, 400);
  assert.equal((await checkpoint(cookie, r2.runId, '100')).statusCode, 400);
});

test('the run limits count per member, not per address: one member is held to 20 starts a minute', async () => {
  const a = await runner('busy@x.com', { cycles: 5 });
  const b = await runner('neighbour@x.com', { cycles: 5 });
  let last;
  for (let i = 0; i < 21; i++) last = await start(a.cookie);
  assert.equal(last.statusCode, 429);
  assert.equal((await start(b.cookie)).statusCode, 200, 'another member on the same address is not held back');
});

test('a run the app never finished is paid with its last saved steps when the next run starts', async () => {
  const { id, cookie } = await runner('crash@x.com', { cycles: 5 });
  const run = (await start(cookie)).json();
  await age(run.runId, 600);
  await checkpoint(cookie, run.runId, 420);
  const me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.activeRun.runId, run.runId);
  assert.equal(me.activeRun.steps, 420);

  const next = (await start(cookie)).json();
  assert.deepEqual([next.previous.runId, next.previous.stars, next.previous.carry, next.previous.endReason], [run.runId, 2, 20, 'replaced']);
  assert.equal(next.carryStart, 20);
  assert.equal(next.runCycles, 3);
  assert.equal((await userRow(id)).stars, 2);
  const open = (await runs(id)).filter((r) => r.status === 'active');
  assert.equal(open.length, 1, 'one run at a time');

  // Even when the new start is refused, the earlier run stays paid.
  const { id: id2, cookie: c2 } = await runner('crash2@x.com', { cycles: 1 });
  const r = (await start(c2)).json();
  await age(r.runId, 600);
  await checkpoint(c2, r.runId, 230);
  const refused = await start(c2);
  assert.equal(refused.statusCode, 402);
  assert.deepEqual(await userRow(id2), { run_cycles: 0, stars: 1, step_carry: 30, shoe_tier: 'leather' });
});

test('a finish is paid once: repeated or simultaneous finishes return the same result', async () => {
  const { id, cookie } = await runner('twice@x.com', { cycles: 10 });
  const run = (await start(cookie)).json();
  await age(run.runId, 600);
  const all = await Promise.all(Array.from({ length: 5 }, () => finishRun(t.ctx, id, run.runId, { steps: 800 })));
  assert.equal(all.filter((r) => !r.repeated).length, 1);
  assert.ok(all.every((r) => r.stars === 4 && r.rewards === 4));
  assert.deepEqual(await userRow(id), { run_cycles: 6, stars: 4, step_carry: 0, shoe_tier: 'leather' });
  const late = (await checkpoint(cookie, run.runId, 2000)).json();
  assert.equal(late.finished, true);
  assert.equal((await userRow(id)).stars, 4);

  const other = await runner('notmine@x.com');
  assert.equal((await finish(other.cookie, run.runId, 999)).statusCode, 404);
  assert.equal((await checkpoint(other.cookie, run.runId, 999)).statusCode, 404);
});

test('a retried start with the same Idempotency-Key returns the same run and does not pay it out', async () => {
  const { cookie } = await runner('retry@x.com', { cycles: 3 });
  const a = (await start(cookie, { source: 'app' }, { 'idempotency-key': 'k-1' })).json();
  const b = (await start(cookie, { source: 'app' }, { 'idempotency-key': 'k-1' })).json();
  assert.equal(a.repeated, false);
  assert.equal(b.repeated, true);
  assert.equal(b.runId, a.runId);
  assert.equal(b.status, 'active');
  const c = (await start(cookie, { source: 'app' }, { 'idempotency-key': 'k-2' })).json();
  assert.notEqual(c.runId, a.runId);
  assert.equal(c.previous.runId, a.runId);
});

test('shoe tiers: gold pays 2 stars a reward, a paused tier cannot start, the daily star limit stops the run', async () => {
  const gold = await runner('gold@x.com', { cycles: 5, tier: 'gold' });
  const g = (await start(gold.cookie)).json();
  assert.deepEqual([g.tier, g.starsPerReward], ['gold', 2]);
  await age(g.runId, 600);
  const gf = (await finish(gold.cookie, g.runId, 400)).json();
  assert.deepEqual([gf.rewards, gf.stars, gf.runCycles], [2, 4, 3]);

  const { config } = await currentSettings(t.db);
  await patch({ shoeTiers: { ...config.shoeTiers, silver: { ...config.shoeTiers.silver, active: false }, leather: { ...config.shoeTiers.leather, dailyStarLimit: 3 } } });
  try {
    const silver = await runner('silver@x.com', { tier: 'silver' });
    const paused = await start(silver.cookie);
    assert.equal(paused.statusCode, 403);
    assert.match(paused.json().error, /paused/);

    const lim = await runner('limit@x.com', { cycles: 10 });
    const r = (await start(lim.cookie)).json();
    assert.equal(r.dailyStarsLeft, 3);
    await age(r.runId, 600);
    const c = (await checkpoint(lim.cookie, r.runId, 700)).json();
    assert.deepEqual([c.starsPending, c.limitReached, c.limit], [3, true, 'daily_limit']);
    const f = (await finish(lim.cookie, r.runId, 1000)).json();
    assert.deepEqual([f.stars, f.runCycles, f.carry, f.endReason], [3, 7, 199, 'daily_limit']);
    const tomorrow = await start(lim.cookie);
    assert.equal(tomorrow.statusCode, 403);
    assert.match(tomorrow.json().error, /today's 3 stars/);
  } finally {
    await patch({ shoeTiers: config.shoeTiers });
  }
});

test('the website test run: for accounts without a membership, can be switched off; only the settings permission may', async () => {
  const { id, cookie } = await runner('switch@x.com', { cycles: 2 });
  await makeUser(t, { email: 'setter@x.com', username: 'setter' });
  const setter = (await staffLogin(t, 'setter@x.com', { permissions: ['settings.edit'] })).cookie;
  await makeUser(t, { email: 'commer@x.com', username: 'commer' });
  const commer = (await staffLogin(t, 'commer@x.com', { permissions: ['commission.edit'] })).cookie;
  const put = (c, config) => req('PUT', '/api/admin/settings', c, { config });

  assert.equal((await startWeb(cookie)).json().test, true);
  assert.equal((await put(commer, { webTestRun: false })).statusCode, 403);
  assert.equal((await put(setter, { webTestRun: false })).statusCode, 200);
  assert.equal((await req('GET', '/api/me', cookie)).json().webTestRun, false);
  const web = await startWeb(cookie);
  assert.equal(web.statusCode, 403);
  assert.match(web.json().error, /switched off/);
  assert.equal((await start(cookie)).statusCode, 200); // the app is unaffected
  await patch({ webTestRun: true });

  const paid = await runner('paid@x.com', { activeDays: 30 });
  const refused = await startWeb(paid.cookie);
  assert.equal(refused.statusCode, 403);
  assert.match(refused.json().error, /without a membership/);
  assert.equal((await userRow(id)).run_cycles, 2);
});

test('sign-in is needed, and the source must be app or web', async () => {
  assert.equal((await req('POST', '/api/me/runs', undefined, { source: 'app' })).statusCode, 401);
  const { cookie } = await login(t, 'badsrc@x.com');
  const r = await req('POST', '/api/me/runs', cookie, { source: 'toaster' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /source must be/);
});

test('running is not money and pays no commission; a sponsor without a membership is still skipped, an active one is paid', async () => {
  await patch({ commissionLevels: [{ type: 'percent', value: '20' }] });
  const idle = await makeUser(t, { email: 'idle@x.com', username: 'idlesp' });            // no membership
  const active = await makeUser(t, { email: 'activesp@x.com', username: 'activesp', activeDays: 30 });
  await t.db.query('UPDATE users SET run_cycles = 3 WHERE id IN (?, ?)', [idle, active]);
  const snap = async () => JSON.stringify([
    (await t.db.query('SELECT COUNT(*) AS n FROM ledger_entries'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM purchases'))[0][0].n,
    (await t.db.query('SELECT COUNT(*) AS n FROM commissions'))[0][0].n,
  ]);
  const before = await snap();
  for (const who of [idle, active]) {
    const r = await startRun(t.ctx, who, { source: 'app' });
    await age(r.runId, 600);
    await finishRun(t.ctx, who, r.runId, { steps: 600 });
  }
  assert.equal(await snap(), before, 'running creates no ledger entry, purchase or commission');
  assert.equal(await balance(t, idle), '0.000000000000000000');

  const c1 = await makeUser(t, { email: 'child1@x.com', username: 'child1', sponsorId: idle, balance: '25' });
  const c2 = await makeUser(t, { email: 'child2@x.com', username: 'child2', sponsorId: active, balance: '25' });
  await buyMembership(t.db, { userId: c1 });
  await buyMembership(t.db, { userId: c2 });
  assert.equal(await balance(t, idle), '0.000000000000000000', 'the sponsor without a membership earns nothing, even after running');
  assert.equal(await balance(t, active), '5.000000000000000000', 'an active sponsor is paid as before');
});

test('staff see the cycles a run used in the member detail, with where it was started', async () => {
  const { id, cookie } = await runner('seen@x.com', { cycles: 3 });
  const r = (await startWeb(cookie)).json();
  await age(r.runId, 600);
  await finish(cookie, r.runId, 400);
  await makeUser(t, { email: 'viewer@x.com', username: 'viewer' });
  const staff = (await staffLogin(t, 'viewer@x.com', { permissions: ['members.view'] })).cookie;
  const d = (await req('GET', `/api/admin/members/${id}`, staff)).json();
  const e = d.runCycleEntries[0];
  assert.deepEqual([e.kind, e.amount, e.run_source, e.run_member], ['reward', -2, 'web', 0]);
  assert.equal(d.member.run_cycles, 1);
  assert.equal(d.member.shoe_tier, 'leather');
  assert.equal(d.starEntries[0].kind, 'run');
});

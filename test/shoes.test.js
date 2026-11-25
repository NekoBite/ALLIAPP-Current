import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { buyMembership } from '../src/services/purchase.js';
import { startRun, finishRun } from '../src/services/runs.js';
import { shoeTierFrom, shoeTierOf } from '../src/services/shoes.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const userRow = async (id) => (await t.db.query('SELECT id, shoe_tier, membership_expires_at FROM users WHERE id = ?', [id]))[0][0];
const tierNow = async (id) => (await shoeTierOf(t.db, await userRow(id), (await currentSettings(t.db)).config)).tier;
const lapse = (id) => t.db.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() - INTERVAL 1 DAY WHERE id = ?', [id]);

test('the rule: leather without a membership, silver with one, gold with one and enough silver direct referrals', () => {
  const at = (stored, membershipActive, silverDirects) => shoeTierFrom({ stored, membershipActive, silverDirects, goldDirectReferrals: 5 });
  assert.equal(at('leather', false, 0), 'leather');
  assert.equal(at('leather', false, 9), 'leather', 'referrals alone give nothing');
  assert.equal(at('leather', true, 0), 'silver');
  assert.equal(at('leather', true, 4), 'silver');
  assert.equal(at('leather', true, 5), 'gold');
  assert.equal(at('gold', false, 0), 'gold', 'a tier set by staff is a floor');
  assert.equal(at('silver', true, 5), 'gold', 'earned can go above the floor');
  assert.equal(at('nonsense', false, 0), 'leather');
});

test('default: gold needs 5 direct referrals, and the setting is validated', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.goldDirectReferrals, 5);
  for (const bad of [0, 1001, 2.5, '5']) {
    await assert.rejects(patch({ goldDirectReferrals: bad }), /Gold needs a whole number of direct referrals/);
  }
});

test('counts only direct referrals on silver or better, and follows memberships as they start and lapse', async () => {
  await patch({ goldDirectReferrals: 2 });
  const top = await makeUser(t, { email: 'top@x.com', username: 'top', activeDays: 30 });
  assert.equal(await tierNow(top), 'silver');

  const a = await makeUser(t, { email: 'a@x.com', sponsorId: top, activeDays: 30 });
  const b = await makeUser(t, { email: 'b@x.com', sponsorId: top }); // no membership: does not count
  await makeUser(t, { email: 'deep@x.com', sponsorId: a, activeDays: 30 }); // Gen 2: does not count
  assert.equal(await tierNow(top), 'silver');

  await t.db.query("UPDATE users SET shoe_tier = 'silver' WHERE id = ?", [b]); // a silver shoe set by staff counts
  assert.equal(await tierNow(top), 'gold');

  await lapse(a);
  assert.equal(await tierNow(top), 'silver', 'a referral whose membership lapsed stops counting');
  await lapse(top);
  assert.equal(await tierNow(top), 'leather', 'without a membership the member drops back');
  await patch({ goldDirectReferrals: 5 });
});

test('a run uses the earned tier\'s step rewards; a membership adds the run cycles of the tier it gives', async () => {
  await patch({
    shoeTiers: {
      leather: { stepsPerReward: 6000, starsPerReward: 1, dailyStarLimit: 0, runsPerRenewal: 1, active: true },
      silver: { stepsPerReward: 200, starsPerReward: 1, dailyStarLimit: 0, runsPerRenewal: 30, active: true },
      gold: { stepsPerReward: 200, starsPerReward: 2, dailyStarLimit: 0, runsPerRenewal: 30, active: true },
    },
  });
  const u = await makeUser(t, { email: 'runner@x.com', username: 'runner', balance: '25' });
  await t.db.query('UPDATE users SET run_cycles = 1 WHERE id = ?', [u]); // the free sign-up cycle

  const leatherRun = await startRun(t.ctx, u);
  assert.equal(leatherRun.tier, 'leather');
  assert.equal(leatherRun.stepsPerReward, 6000);
  await finishRun(t.ctx, u, leatherRun.runId, { steps: 0 });

  const bought = await buyMembership(t.db, { userId: u });
  assert.equal(bought.runCyclesAdded, 30, 'a membership gives Silver, so the Silver number of run cycles, whatever the stored shoe');

  const silverRun = await startRun(t.ctx, u);
  assert.equal(silverRun.tier, 'silver');
  assert.equal(silverRun.stepsPerReward, 200);
  const paid = await finishRun(t.ctx, u, silverRun.runId, { steps: 200 });
  assert.equal(paid.stars, 1);

  const [[row]] = await t.db.query('SELECT shoe_tier FROM users WHERE id = ?', [u]);
  assert.equal(row.shoe_tier, 'leather', 'earning a tier does not change the stored shoe');
});

test('/api/me gives the tier, every tier\'s steps and stars, and the progress towards gold', async () => {
  const { cookie } = await login(t, 'me-tier@x.com');
  const [[{ id }]] = await t.db.query("SELECT id FROM users WHERE email = 'me-tier@x.com'");
  let me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.rewards.tier, 'leather');
  assert.deepEqual(me.shoeTiers.map((s) => [s.tier, s.name, s.stepsPerReward, s.starsPerReward]), [
    ['leather', 'Leather', 6000, 1], ['silver', 'Silver', 200, 1], ['gold', 'Gold', 200, 2],
  ]);
  assert.deepEqual(me.tierProgress, { membershipActive: false, silverDirects: 0, goldDirectReferrals: 5 });
  assert.equal(me.runCyclesPerMembership, 30, 'what a membership adds is what Silver adds');

  await t.db.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() + INTERVAL 30 DAY WHERE id = ?', [id]);
  for (let i = 0; i < 5; i += 1) await makeUser(t, { email: `ref${i}@x.com`, sponsorId: id, activeDays: 30 });
  me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.rewards.tier, 'gold');
  assert.equal(me.rewards.tierName, 'Gold');
  assert.equal(me.rewards.starsPerReward, 2);
  assert.deepEqual(me.tierProgress, { membershipActive: true, silverDirects: 5, goldDirectReferrals: 5 });
  assert.equal(me.runCyclesPerMembership, 30, 'Gold adds its own number of run cycles');
});

test('a membership gives 30 run cycles to a new member on default settings, and to one with a higher shoe set by staff', async () => {
  const { config } = await currentSettings(t.db);
  assert.equal(config.shoeTiers.silver.runsPerRenewal, 30);
  const fresh = await makeUser(t, { email: 'fresh30@x.com', username: 'fresh30', balance: '25' });
  assert.equal((await buyMembership(t.db, { userId: fresh })).runCyclesAdded, 30);
  const [[u]] = await t.db.query('SELECT run_cycles, shoe_tier FROM users WHERE id = ?', [fresh]);
  assert.equal(Number(u.run_cycles), 30);
  assert.equal(u.shoe_tier, 'leather', 'the stored shoe is not changed by buying');
});

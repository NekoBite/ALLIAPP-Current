import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin } from './helpers.js';
import { currentSettings, saveSettings, validateSettings } from '../src/services/settings.js';
import { swapStars } from '../src/services/swap.js';

let t;
let boss;
before(async () => {
  t = await setup();
  await makeUser(t, { email: 'rw-boss@x.com', username: 'rwboss' });
  boss = (await staffLogin(t, 'rw-boss@x.com', { role: 'superadmin' })).cookie;
});
after(async () => { await t.close(); });

const req = (method, url, cookie, payload, headers = {}) => t.app.inject({ method, url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const row = async (id) => (await t.db.query('SELECT stars, alli_balance, shoe_tier FROM users WHERE id = ?', [id]))[0][0];
const swap = (cookie, stars, key = `k-${Math.random().toString(36).slice(2)}`) => req('POST', '/api/me/stars/swap', cookie, { stars }, { 'idempotency-key': key });
async function member(email, stars = 0) {
  const id = await makeUser(t, { email, username: email.split('@')[0].replace(/[^a-z0-9]/g, '') });
  await t.db.query('UPDATE users SET stars = ? WHERE id = ?', [stars, id]);
  return { id, cookie: (await login(t, email)).cookie };
}

test('the swap is closed until staff set the ALLI price and switch it on; the price cannot be 0 while it is on', async () => {
  const { config } = await currentSettings(t.db);
  assert.deepEqual([config.swapEnabled, config.alliPriceUsdt, config.swapMinStars, config.starValue], [false, '0', 1, '1']);
  const m = await member('closed@x.com', 5);
  const r = await swap(m.cookie, 2);
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /not open yet/);
  assert.equal((await req('GET', '/api/me', m.cookie)).json().swap.enabled, false);
  assert.throws(() => validateSettings({ ...config, swapEnabled: true }), /Set the ALLI price/);
  assert.throws(() => validateSettings({ ...config, swapEnabled: true, alliPriceUsdt: '0.5', starValue: '0' }), /Set the ALLI price/);
});

test('one star is worth starValue USDT of ALLI at the ALLI price; stars go, ALLI comes, each with its history', async () => {
  await patch({ alliPriceUsdt: '0.25', swapEnabled: true, swapMinStars: 2 });
  const m = await member('swapper@x.com', 10);
  const me = (await req('GET', '/api/me', m.cookie)).json();
  assert.deepEqual(me.swap, { enabled: true, starValue: '1', alliPriceUsdt: '0.25', alliPerStar: '4', minStars: 2 });

  const r = await swap(m.cookie, 3, 'swap-1');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { stars: 3, alli: '12', alliPerStar: '4', starsLeft: 7, alliBalance: '12', repeated: false });
  const again = (await swap(m.cookie, 3, 'swap-1')).json();
  assert.equal(again.repeated, true);
  assert.equal(again.alli, '12');
  assert.deepEqual([(await row(m.id)).stars, (await row(m.id)).alli_balance], [7, '12.000000000000000000']);

  const stars = (await req('GET', '/api/me/stars', m.cookie)).json();
  assert.deepEqual([stars[0].kind, stars[0].amount, stars[0].balanceAfter], ['swap', -3, 7]);
  const alli = (await req('GET', '/api/me/alli', m.cookie)).json();
  assert.deepEqual([alli[0].kind, alli[0].amount, alli[0].balanceAfter, alli[0].stars], ['swap', '12', '12', 3]);
  const [[logged]] = await t.db.query("SELECT details FROM audit_log WHERE action = 'member.swap_stars' ORDER BY id DESC LIMIT 1");
  assert.equal((typeof logged.details === 'string' ? JSON.parse(logged.details) : logged.details).alli, '12');

  // A new rate applies to the next swap only.
  await patch({ starValue: '1', alliPriceUsdt: '3' });
  const r2 = (await swap(m.cookie, 2)).json();
  assert.deepEqual([r2.alli, r2.alliPerStar, r2.alliBalance], ['0.666666666666666666', '0.333333333333333333', '12.666666666666666666']);
  assert.equal((await req('GET', '/api/me', m.cookie)).json().alliBalance, '12.666666666666666666');
});

test('the swap refuses too few, too many, part stars, and a missing request key; nothing changes', async () => {
  await patch({ alliPriceUsdt: '0.5', swapEnabled: true, swapMinStars: 2 });
  const m = await member('refuse@x.com', 4);
  for (const n of [1, 5, 1.5, '2', 0, -1]) {
    assert.equal((await swap(m.cookie, n)).statusCode, 400, `stars ${n}`);
  }
  assert.equal((await req('POST', '/api/me/stars/swap', m.cookie, { stars: 2 })).statusCode, 400, 'no key');
  assert.deepEqual([(await row(m.id)).stars, (await row(m.id)).alli_balance], [4, '0.000000000000000000']);
});

test('simultaneous swaps never take more stars than the member has', async () => {
  await patch({ alliPriceUsdt: '1', swapEnabled: true, swapMinStars: 1 });
  const m = await member('race@x.com', 5);
  const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => swapStars(t.ctx, m.id, { stars: 2, idempotencyKey: `r-${i}` })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  assert.deepEqual([(await row(m.id)).stars, (await row(m.id)).alli_balance], [1, '4.000000000000000000']);
});

test('staff change a member’s shoe tier with a reason, audited; it sets the rewards and what a renewal adds', async () => {
  const m = await member('tiered@x.com');
  const set = (cookie, body) => req('POST', `/api/admin/members/${m.id}/shoe-tier`, cookie, body);
  assert.equal((await set(boss, { tier: 'platinum', reason: 'x' })).statusCode, 400);
  assert.equal((await set(boss, { tier: 'gold', reason: ' ' })).statusCode, 400);
  const r = await set(boss, { tier: 'gold', reason: 'Bought the gold NFT' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, before: 'leather', after: 'gold' });
  const me = (await req('GET', '/api/me', m.cookie)).json();
  assert.deepEqual([me.rewards.tier, me.rewards.tierName, me.rewards.starsPerReward, me.runCyclesPerMembership], ['gold', 'Gold', 2, 30]);
  const detail = (await req('GET', `/api/admin/members/${m.id}`, boss)).json();
  assert.equal(detail.member.shoe_tier, 'gold');

  await makeUser(t, { email: 'tier-viewer@x.com' });
  const viewer = (await staffLogin(t, 'tier-viewer@x.com', { permissions: ['members.view'] })).cookie;
  assert.equal((await set(viewer, { tier: 'silver', reason: 'x' })).statusCode, 403);
});

test('Quests & Rewards settings: each tier is checked, only the settings permission may change them', async () => {
  const { config } = await currentSettings(t.db);
  const tiers = (p) => ({ ...config, shoeTiers: { ...config.shoeTiers, leather: { ...config.shoeTiers.leather, ...p } } });
  assert.throws(() => validateSettings(tiers({ stepsPerReward: 0 })), /Leather: required steps/);
  assert.throws(() => validateSettings(tiers({ starsPerReward: 1.5 })), /Leather: stars per reward/);
  assert.throws(() => validateSettings(tiers({ dailyStarLimit: -1 })), /Leather: daily limit/);
  assert.throws(() => validateSettings({ ...config, shoeTiers: { ...config.shoeTiers, diamond: {} } }), /Unknown shoe tier/);
  assert.throws(() => validateSettings({ ...config, maxStepsPerMinute: 5000 }), /maxStepsPerMinute/);
  assert.throws(() => validateSettings({ ...config, maxStepsPerMinute: 30 }), /maxStepsPerMinute/);
  assert.equal(validateSettings({ ...config, maxStepsPerMinute: 0 }).maxStepsPerMinute, 0);
  assert.equal(validateSettings(tiers({ stepsPerReward: 6000, active: false })).shoeTiers.leather.active, false);

  await makeUser(t, { email: 'tier-comm@x.com' });
  const comm = (await staffLogin(t, 'tier-comm@x.com', { permissions: ['commission.edit'] })).cookie;
  const body = { config: { shoeTiers: tiers({ stepsPerReward: 6000 }).shoeTiers } };
  assert.equal((await req('PUT', '/api/admin/settings', comm, body)).statusCode, 403);
  const ok = await req('PUT', '/api/admin/settings', boss, body);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().config.shoeTiers.leather.stepsPerReward, 6000);
  await patch({ shoeTiers: config.shoeTiers });
});

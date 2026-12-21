import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, login, makeUser } from './helpers.js';
import { depositAddressFor } from '../src/lib/wallet.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

test('email code sign-up creates the account, sets sponsor from the referral link, and assigns a deposit address', async () => {
  const sponsorId = await makeUser(t, { email: 'sponsor@example.com', username: 'Somchai' });
  const { cookie, body } = await login(t, 'New.User@Example.com', 'somchai'); // username lookup is case-insensitive
  assert.equal(body.created, true);
  assert.equal(body.needsUsername, true);

  const me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.email, 'new.user@example.com');
  assert.equal(me.sponsor, 'Somchai');
  assert.equal(me.balance, '0.000000000000000000');
  const [[u]] = await t.db.query('SELECT id, sponsor_id FROM users WHERE email = ?', ['new.user@example.com']);
  assert.equal(u.sponsor_id, sponsorId);
  assert.equal(me.depositAddress, depositAddressFor(t.cfg.depositXpub, u.id));
});

test('second login does not create a new account or change the sponsor', async () => {
  await makeUser(t, { email: 'other@example.com', username: 'other' });
  const { body } = await login(t, 'new.user@example.com', 'other');
  assert.equal(body.created, false);
  const [[u]] = await t.db.query(
    'SELECT s.username FROM users u JOIN users s ON s.id = u.sponsor_id WHERE u.email = ?', ['new.user@example.com'],
  );
  assert.equal(u.username, 'Somchai');
});

test('wrong codes are rejected and the code locks after 5 attempts', async () => {
  const email = 'locked@example.com';
  await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email } });
  const code = t.sent.at(-1).subject.match(/(\d{6})/)[1];
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email, code: wrong } });
    assert.equal(r.statusCode, 400);
  }
  const r = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email, code } });
  assert.equal(r.statusCode, 400, 'correct code must not work after lockout');
});

test('usernames: validated, unique case-insensitively, and set only once', async () => {
  const { cookie } = await login(t, 'picker@example.com');
  const put = (username) => t.app.inject({ method: 'PUT', url: '/api/me/username', headers: { cookie }, payload: { username } });

  assert.equal((await put('ab')).statusCode, 400);
  assert.equal((await put('bad name!')).statusCode, 400);
  assert.equal((await put('Admin')).statusCode, 400);
  const taken = await put('SOMCHAI');
  assert.equal(taken.statusCode, 400);
  assert.match(taken.json().error, /taken/);

  assert.equal((await put('Picker_01')).statusCode, 200);
  const again = await put('Picker_02');
  assert.equal(again.statusCode, 400);
  assert.match(again.json().error, /cannot be changed/);
});

test('protected routes require a session', async () => {
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me' })).statusCode, 401);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/admin/settings' })).statusCode, 401);
  const { cookie } = await login(t, 'plain@example.com');
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/admin/settings', headers: { cookie } })).statusCode, 403);
});

test('public info exposes the live price and commission levels, and nothing private', async () => {
  const r = await t.app.inject({ method: 'GET', url: '/api/public/info' });
  assert.equal(r.statusCode, 200);
  const info = r.json();
  assert.equal(info.membershipPrice, '25');
  assert.ok(Array.isArray(info.commissionLevels));
  assert.deepEqual(Object.keys(info).sort(), [
    'commissionLevels', 'extraRunPrice', 'googleEnabled', 'maintenance', 'maintenanceMessage', 'membershipDays',
    'membershipPrice', 'referralRequired', 'runCyclesPerMembership', 'season', 'signupRunCycles', 'starValue', 'stepsPerReward',
  ]);
});

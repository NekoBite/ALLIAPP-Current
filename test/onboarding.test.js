import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { setup, login, makeUser, staffLogin } from './helpers.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const me = async (cookie) => (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
const ready = (cookie, address) => t.app.inject({ method: 'POST', url: '/api/me/wallet-ready', headers: { cookie }, payload: { address } });

test('no wallet is made at sign-up: a new member is never sent to the wallet screen and has no wallet address', async () => {
  const { cookie } = await login(t, 'newbie@example.com');
  assert.equal((await me(cookie)).onboarded, true);
  assert.equal((await me(cookie)).walletAddress, null);
});

test('an app build still showing the retired wallet screen can save its address once; the first address wins', async () => {
  const { cookie } = await login(t, 'stale_tab@example.com');
  assert.equal((await ready(cookie, 'not an address')).statusCode, 400);
  assert.equal((await ready(cookie, undefined)).statusCode, 400);
  assert.equal((await me(cookie)).walletAddress, null, 'a refused address is not saved');

  const first = Wallet.createRandom().address;
  assert.equal((await ready(cookie, first)).statusCode, 200);
  const after = await me(cookie);
  assert.deepEqual([after.onboarded, after.walletAddress], [true, first]);

  await ready(cookie, Wallet.createRandom().address);
  assert.equal((await me(cookie)).walletAddress, first, 'it cannot be swapped by a second call');
  assert.equal((await t.app.inject({ method: 'POST', url: '/api/me/wallet-ready', payload: { address: first } })).statusCode, 401);
});

test('accounts that existed before onboarding, and staff, are not sent to the wallet screen', async () => {
  const id = await makeUser(t, { email: 'old@example.com', username: 'old_timer' });
  await t.db.query('UPDATE users SET onboarded_at = UTC_TIMESTAMP() WHERE id = ?', [id]);
  assert.equal((await me((await login(t, 'old@example.com')).cookie)).onboarded, true);

  await makeUser(t, { email: 'crew@example.com', username: 'crew_one' });
  const { cookie } = await staffLogin(t, 'crew@example.com');
  assert.equal((await me(cookie)).onboarded, true, 'staff are treated as done');
});

// ---------------------------------------------------------------------------------------------- Google

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims) => `${b64({ alg: 'RS256' })}.${b64({
  iss: 'https://accounts.google.com', aud: 'test-client', exp: Math.floor(Date.now() / 1000) + 600,
  email_verified: true, ...claims,
})}.sig`;

/** Stands in for Google's token endpoint. Records what it was sent. */
const fakeGoogle = (claims, { ok = true } = {}) => {
  const calls = [];
  t.ctx.fetch = async (url, init) => {
    calls.push({ url, body: Object.fromEntries(init.body) });
    return { ok, status: ok ? 200 : 400, json: async () => ({ id_token: idToken(claims) }) };
  };
  return calls;
};
const enableGoogle = () => { t.cfg.google = { clientId: 'test-client', clientSecret: 'test-secret' }; };
const disableGoogle = () => { t.cfg.google = { clientId: '', clientSecret: '' }; delete t.ctx.fetch; };

/** Runs the whole round trip and returns the callback response. */
async function viaGoogle(claims, { ref, query = {}, mangleState = false } = {}) {
  const start = await t.app.inject({ method: 'GET', url: `/api/auth/google${ref ? `?ref=${ref}` : ''}` });
  assert.equal(start.statusCode, 302);
  const to = new URL(start.headers.location);
  const cookie = start.cookies.find((c) => c.name === 'g_oauth');
  const calls = fakeGoogle(claims);
  const state = mangleState ? 'forged' : to.searchParams.get('state');
  const res = await t.app.inject({
    method: 'GET',
    url: `/api/auth/google/callback?${new URLSearchParams({ code: 'the-code', state, ...query })}`,
    headers: { cookie: `g_oauth=${cookie.value}` },
  });
  return { res, to, calls };
}
const sidOf = (res) => res.cookies.find((c) => c.name === 'sid')?.value;

test('Google is off until the client id and secret are set: the button is greyed out and the route refuses', async () => {
  disableGoogle();
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/public/info' })).json().googleEnabled, false);
  const r = await t.app.inject({ method: 'GET', url: '/api/auth/google' });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, /e=google_off/);
  enableGoogle();
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/public/info' })).json().googleEnabled, true);
});

test('Google sign-in sends the browser to Google with a state and a PKCE challenge, and keeps the secrets in a cookie', async () => {
  enableGoogle();
  const r = await t.app.inject({ method: 'GET', url: '/api/auth/google' });
  const u = new URL(r.headers.location);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('client_id'), 'test-client');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'openid email');
  assert.match(u.searchParams.get('redirect_uri'), /\/api\/auth\/google\/callback$/);
  const cookie = r.cookies.find((c) => c.name === 'g_oauth');
  assert.equal(cookie.httpOnly, true);
  assert.ok(cookie.value.startsWith(`${u.searchParams.get('state')}.`));
  assert.ok(!r.headers.location.includes(cookie.value.split('.')[1]), 'the PKCE verifier is never put in the URL');
});

test('a first Google sign-in creates the account with the referrer as sponsor, and the session works', async () => {
  enableGoogle();
  const sponsorId = await makeUser(t, { email: 'host@example.com', username: 'HostUser' });
  const { res, to, calls } = await viaGoogle({ sub: 'g-111', email: 'Guest@Gmail.com' }, { ref: 'hostuser' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/');
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].body.client_secret, 'test-secret');
  assert.equal(calls[0].body.code_verifier.length, 43);
  assert.equal(calls[0].body.code_challenge, undefined);
  assert.ok(to.searchParams.get('code_challenge'));

  const cookie = `sid=${sidOf(res)}`;
  const mine = await me(cookie);
  assert.equal(mine.email, 'guest@gmail.com');
  assert.equal(mine.username, null, 'the username step comes next');
  assert.equal(mine.onboarded, true, 'no wallet screen');
  assert.equal(mine.sponsor, 'HostUser');
  const [[u]] = await t.db.query('SELECT sponsor_id, google_sub, password_hash FROM users WHERE email = ?', ['guest@gmail.com']);
  assert.deepEqual([u.sponsor_id, u.google_sub, u.password_hash], [sponsorId, 'g-111', null]);
});

test('signing in with Google again finds the same account; an existing email is linked, not duplicated', async () => {
  enableGoogle();
  const again = await viaGoogle({ sub: 'g-111', email: 'guest@gmail.com' });
  assert.equal(again.res.headers.location, '/');
  assert.equal((await t.db.query('SELECT COUNT(*) AS n FROM users WHERE email = ?', ['guest@gmail.com']))[0][0].n, 1);

  await makeUser(t, { email: 'member@example.com', username: 'member_one' });
  const linked = await viaGoogle({ sub: 'g-222', email: 'member@example.com' });
  const mine = await me(`sid=${sidOf(linked.res)}`);
  assert.equal(mine.username, 'member_one', 'it is the same account');
  assert.equal((await t.db.query('SELECT google_sub FROM users WHERE email = ?', ['member@example.com']))[0][0].google_sub, 'g-222');

  const other = await viaGoogle({ sub: 'g-999', email: 'member@example.com' });
  assert.match(other.res.headers.location, /e=linked/, 'a different Google account cannot take over a linked one');
  assert.equal(sidOf(other.res), undefined);
});

test('Google sign-in is refused for a forged state, a missing cookie, a Google error, an unverified email and the wrong app', async () => {
  enableGoogle();
  const forged = await viaGoogle({ sub: 'g-3', email: 'a@gmail.com' }, { mangleState: true });
  assert.match(forged.res.headers.location, /e=google_failed/);
  assert.equal(sidOf(forged.res), undefined);

  const nocookie = await t.app.inject({ method: 'GET', url: '/api/auth/google/callback?code=x&state=y' });
  assert.match(nocookie.headers.location, /e=google_failed/);

  const denied = await viaGoogle({ sub: 'g-3', email: 'a@gmail.com' }, { query: { error: 'access_denied', code: '' } });
  assert.match(denied.res.headers.location, /e=google_cancelled/);

  const unverified = await viaGoogle({ sub: 'g-4', email: 'b@gmail.com', email_verified: false });
  assert.match(unverified.res.headers.location, /e=google_failed/);
  const wrongApp = await viaGoogle({ sub: 'g-5', email: 'c@gmail.com', aud: 'someone-elses-client' });
  assert.match(wrongApp.res.headers.location, /e=google_failed/);
  const expired = await viaGoogle({ sub: 'g-6', email: 'd@gmail.com', exp: 1 });
  assert.match(expired.res.headers.location, /e=google_failed/);
  for (const e of ['b@gmail.com', 'c@gmail.com', 'd@gmail.com']) {
    assert.equal((await t.db.query('SELECT COUNT(*) AS n FROM users WHERE email = ?', [e]))[0][0].n, 0, 'no account was made');
  }
});

test('staff and suspended members cannot use Google, and invitation-only sign-up still needs a referrer', async () => {
  enableGoogle();
  await makeUser(t, { email: 'boss2@example.com', username: 'boss_two' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE email = 'boss2@example.com'");
  const staff = await viaGoogle({ sub: 'g-7', email: 'boss2@example.com' });
  assert.match(staff.res.headers.location, /e=staff/);
  assert.equal(sidOf(staff.res), undefined);

  await makeUser(t, { email: 'banned@example.com', username: 'banned_one' });
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE email = ?', ['banned@example.com']);
  assert.match((await viaGoogle({ sub: 'g-8', email: 'banned@example.com' })).res.headers.location, /e=suspended/);

  const { currentSettings, saveSettings } = await import('../src/services/settings.js');
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { config: { ...config, referralRequired: true }, actorId: null, note: 'test' });
  try {
    assert.match((await viaGoogle({ sub: 'g-9', email: 'nobody@gmail.com' })).res.headers.location, /e=invite/);
    assert.equal((await t.db.query('SELECT COUNT(*) AS n FROM users WHERE email = ?', ['nobody@gmail.com']))[0][0].n, 0);
    await makeUser(t, { email: 'inviter@example.com', username: 'inviter_1' });
    assert.equal((await viaGoogle({ sub: 'g-10', email: 'invited@gmail.com' }, { ref: 'inviter_1' })).res.headers.location, '/');
  } finally {
    await saveSettings(t.db, { config: { ...config, referralRequired: false }, actorId: null, note: 'test' });
  }
});

test('Google sign-in set up for another host first sends the browser to the public address', async () => {
  enableGoogle();
  const r = await t.app.inject({ method: 'GET', url: '/api/auth/google?ref=somebody', headers: { host: 'allirun.allicoin.io' } });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `${t.cfg.publicUrl}/api/auth/google?ref=somebody`);
  assert.equal(r.cookies.length, 0, 'no state is kept on the wrong host');
  disableGoogle();
});

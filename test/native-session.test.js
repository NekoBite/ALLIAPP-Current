import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setup, login, makeUser } from './helpers.js';

// The native app signs in like the web build, but asks for its session token in the body (X-Alli-Client: app) and
// sends it back as Authorization: Bearer. The web build keeps the httpOnly cookie and never sees a token.

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const APP = { 'x-alli-client': 'app' };
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const me = (headers) => t.app.inject({ method: 'GET', url: '/api/me', headers });

/** The emailed-code sign-in, as the app does it. Returns the response. */
async function appCodeSignIn(email, ref) {
  await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email } });
  const code = t.sent.filter((m) => m.to === email).at(-1).subject.match(/(\d{6})/)[1];
  return t.app.inject({ method: 'POST', url: '/api/auth/verify', headers: APP, payload: { email, code, ref } });
}

test('app sign-in with an emailed code: the token comes in the body, no cookie is set, and the token works as a bearer', async () => {
  const res = await appCodeSignIn('phone.one@example.com');
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.created, true);
  assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(res.cookies.find((c) => c.name === 'sid'), undefined, 'the app gets no cookie');

  const r = await me(bearer(body.token));
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().email, 'phone.one@example.com');
  assert.equal((await me(bearer('not-a-session'))).statusCode, 401);
  assert.equal((await me({ authorization: 'Basic abc' })).statusCode, 401);
});

test('the web build never gets the token in a body: cookie only', async () => {
  const email = 'browser@example.com';
  await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email } });
  const code = t.sent.filter((m) => m.to === email).at(-1).subject.match(/(\d{6})/)[1];
  const res = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email, code } });
  assert.equal(res.statusCode, 200);
  assert.equal('token' in res.json(), false);
  assert.ok(res.cookies.find((c) => c.name === 'sid')?.httpOnly);
});

test('app sign-in with a password returns a token; the web answer to the same sign-in does not', async () => {
  const { cookie } = await login(t, 'pw.phone@example.com');
  assert.equal((await t.app.inject({ method: 'PUT', url: '/api/auth/password', headers: { cookie }, payload: { password: 'a long enough pass 1' } })).statusCode, 200);

  const payload = { email: 'pw.phone@example.com', password: 'a long enough pass 1' };
  const web = await t.app.inject({ method: 'POST', url: '/api/auth/login', payload });
  assert.equal(web.statusCode, 200);
  assert.equal('token' in web.json(), false);

  const app = await t.app.inject({ method: 'POST', url: '/api/auth/login', headers: APP, payload });
  assert.equal(app.statusCode, 200);
  assert.equal(app.cookies.find((c) => c.name === 'sid'), undefined);
  assert.equal((await me(bearer(app.json().token))).json().email, 'pw.phone@example.com');
});

test('a bearer token is the same session as a cookie: member calls, password change keeps it, sign-out ends it', async () => {
  const { token } = (await appCodeSignIn('both.ways@example.com')).json();
  // The same token works as the cookie would, and a bearer wins over a stale cookie.
  assert.equal((await me({ cookie: `sid=${token}` })).statusCode, 200);
  assert.equal((await me({ ...bearer(token), cookie: 'sid=stale' })).statusCode, 200);

  // A member call that changes something.
  const u = await t.app.inject({ method: 'PUT', url: '/api/me/username', headers: bearer(token), payload: { username: 'both_ways' } });
  assert.equal(u.statusCode, 200);

  // A second session elsewhere, then a password change from the app: the app's session stays, the other goes.
  const other = (await appCodeSignIn('both.ways@example.com')).json().token;
  const setPw = await t.app.inject({ method: 'PUT', url: '/api/me/password', headers: bearer(token), payload: { password: 'another good pass 2' } });
  assert.equal(setPw.statusCode, 200, setPw.body);
  assert.equal((await me(bearer(token))).statusCode, 200, 'the session that changed the password is kept');
  assert.equal((await me(bearer(other))).statusCode, 401, 'every other session is signed out');

  const out = await t.app.inject({ method: 'POST', url: '/api/auth/logout', headers: bearer(token) });
  assert.equal(out.statusCode, 200);
  assert.equal((await me(bearer(token))).statusCode, 401, 'sign-out revokes the token on the server');
});

test('a suspended member\'s bearer token stops working', async () => {
  const { token } = (await appCodeSignIn('suspend.me@example.com')).json();
  await t.db.query("UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE email = 'suspend.me@example.com'");
  assert.equal((await me(bearer(token))).statusCode, 401);
});

// ------------------------------------------------------------------------------------- Google, from the app

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (claims) => `${b64({ alg: 'RS256' })}.${b64({
  iss: 'https://accounts.google.com', aud: 'test-client', exp: Math.floor(Date.now() / 1000) + 600,
  email_verified: true, ...claims,
})}.sig`;
const enableGoogle = () => {
  t.cfg.google = { clientId: 'test-client', clientSecret: 'test-secret' };
  t.ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id_token: idToken(t.claims) }) });
};
const pkce = () => {
  const verifier = createHash('sha256').update(String(Math.random())).digest('base64url'); // 43 characters
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** The phone's browser half: start, Google, callback. Returns the callback's redirect as a URL. */
async function appGoogle(claims, { challenge, ref, query = {} }) {
  t.claims = claims;
  const q = new URLSearchParams({ app: '1', cc: challenge, ...(ref ? { ref } : {}) });
  const start = await t.app.inject({ method: 'GET', url: `/api/auth/google?${q}` });
  assert.equal(start.statusCode, 302);
  const to = new URL(start.headers.location);
  assert.equal(to.hostname, 'accounts.google.com');
  const cookie = start.cookies.find((c) => c.name === 'g_oauth');
  const res = await t.app.inject({
    method: 'GET',
    url: `/api/auth/google/callback?${new URLSearchParams({ code: 'the-code', state: to.searchParams.get('state'), ...query })}`,
    headers: { cookie: `g_oauth=${cookie.value}` },
  });
  assert.equal(res.statusCode, 302);
  assert.equal(res.cookies.find((c) => c.name === 'sid'), undefined, 'the browser gets no session: it is not the app');
  return new URL(res.headers.location);
}
const exchange = (payload) => t.app.inject({ method: 'POST', url: '/api/auth/app/exchange', payload });

test('Google from the app: back to alli://auth with a one-time code, swapped (with the verifier) for a token once', async () => {
  enableGoogle();
  await makeUser(t, { email: 'g.sponsor@example.com', username: 'gsponsor' });
  const { verifier, challenge } = pkce();
  const back = await appGoogle({ sub: 'g-app-1', email: 'g.app@example.com' }, { challenge, ref: 'gsponsor' });
  assert.equal(`${back.protocol}//${back.host}`, 'alli://auth');
  const code = back.searchParams.get('c');
  assert.ok(code);
  const [[row]] = await t.db.query('SELECT COUNT(*) AS n FROM app_sign_in_codes');
  assert.equal(Number(row.n), 1);

  const res = await exchange({ code, verifier });
  assert.equal(res.statusCode, 200, res.body);
  const { token, needsUsername } = res.json();
  assert.equal(needsUsername, true);
  const profile = (await me(bearer(token))).json();
  assert.equal(profile.email, 'g.app@example.com');
  assert.equal(profile.sponsor, 'gsponsor', 'the invite rides along');

  assert.equal((await exchange({ code, verifier })).statusCode, 400, 'a code works once');
});

test('Google from the app: a wrong verifier burns the code, and an expired code is refused', async () => {
  enableGoogle();
  const { verifier, challenge } = pkce();
  const code = (await appGoogle({ sub: 'g-app-2', email: 'g.two@example.com' }, { challenge })).searchParams.get('c');
  assert.equal((await exchange({ code, verifier: pkce().verifier })).statusCode, 400, 'another app holding the code cannot use it');
  assert.equal((await exchange({ code, verifier })).statusCode, 400, 'and the code is gone after that try');
  assert.equal((await exchange({ code: 'made-up', verifier })).statusCode, 400);
  assert.equal((await exchange({})).statusCode, 400);

  const late = pkce();
  const lateCode = (await appGoogle({ sub: 'g-app-2', email: 'g.two@example.com' }, { challenge: late.challenge })).searchParams.get('c');
  await t.db.query('UPDATE app_sign_in_codes SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND');
  assert.equal((await exchange({ code: lateCode, verifier: late.verifier })).statusCode, 400);
});

test('Google from the app: refusals and a cancel go back to the app as alli://auth?e=…, and a bad challenge never reaches Google', async () => {
  enableGoogle();
  const { challenge } = pkce();
  const cancelled = await appGoogle({ sub: 'g-x', email: 'g.x@example.com' }, { challenge, query: { error: 'access_denied' } });
  assert.equal(cancelled.href, 'alli://auth?e=google_cancelled');

  await makeUser(t, { email: 'g.staff@example.com', username: 'gstaff' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE email = 'g.staff@example.com'");
  const staff = await appGoogle({ sub: 'g-staff', email: 'g.staff@example.com' }, { challenge });
  assert.equal(staff.href, 'alli://auth?e=staff');

  const bad = await t.app.inject({ method: 'GET', url: '/api/auth/google?app=1&cc=short' });
  assert.equal(bad.statusCode, 302);
  assert.equal(bad.headers.location, 'alli://auth?e=google_failed');
});

test('Google on the web is unchanged: a cookie and a redirect home, never alli://', async () => {
  enableGoogle();
  t.claims = { sub: 'g-web', email: 'g.web@example.com' };
  const start = await t.app.inject({ method: 'GET', url: '/api/auth/google' });
  const to = new URL(start.headers.location);
  const res = await t.app.inject({
    method: 'GET',
    url: `/api/auth/google/callback?${new URLSearchParams({ code: 'c', state: to.searchParams.get('state') })}`,
    headers: { cookie: `g_oauth=${start.cookies.find((c) => c.name === 'g_oauth').value}` },
  });
  assert.equal(res.headers.location, '/');
  assert.ok(res.cookies.find((c) => c.name === 'sid')?.value);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, login, makeUser } from './helpers.js';
import { hashPassword, verifyPassword, passwordProblem } from '../src/lib/password.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const put = (cookie, password) => t.app.inject({ method: 'PUT', url: '/api/me/password', headers: { cookie }, payload: { password } });
const signIn = (email, password) => t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
const me = async (cookie) => (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();

test('hashes are salted, verify, and reject a wrong password or a mangled hash', async () => {
  const a = await hashPassword('correct horse battery');
  const b = await hashPassword('correct horse battery');
  assert.notEqual(a, b);
  assert.match(a, /^scrypt\$32768\$8\$3\$/);
  assert.equal(await verifyPassword('correct horse battery', a), true);
  assert.equal(await verifyPassword('correct horse batterz', a), false);
  assert.equal(await verifyPassword('x', 'not-a-hash'), false);
  assert.equal(await verifyPassword('x', null), false);
});

test('password rules: length only, and not the email address', () => {
  assert.equal(passwordProblem('longenough', 'a@b.co'), null);
  assert.match(passwordProblem('short', 'a@b.co'), /at least 8/);
  assert.match(passwordProblem('x'.repeat(129), 'a@b.co'), /at most 128/);
  assert.match(passwordProblem('A@B.co.uk', 'a@b.co.uk'), /email/);
  assert.match(passwordProblem(undefined, 'a@b.co'), /Enter a password/);
});

test('sign-up: the code sign-in says a password is needed, it is set once, and then password sign-in works', async () => {
  const { cookie, body } = await login(t, 'fresh@example.com');
  assert.equal(body.created, true);
  assert.equal(body.needsPassword, true);
  assert.deepEqual([(await me(cookie)).needsPassword, (await me(cookie)).hasPassword], [true, false]);

  assert.equal((await put(cookie, 'short')).statusCode, 400);
  assert.equal((await put(cookie, 'a good password')).statusCode, 200);
  const after = await me(cookie);
  assert.deepEqual([after.needsPassword, after.hasPassword], [false, true]);

  const res = await signIn('Fresh@Example.com', 'a good password');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().needsUsername, true);
  const cookie2 = `sid=${res.cookies.find((c) => c.name === 'sid').value}`;
  assert.equal((await me(cookie2)).email, 'fresh@example.com');

  const [[row]] = await t.db.query('SELECT password_hash FROM users WHERE email = ?', ['fresh@example.com']);
  assert.ok(row.password_hash.startsWith('scrypt$'));
  assert.ok(!JSON.stringify(await me(cookie2)).includes('scrypt'), 'the hash must never be sent to the client');
});

test('a wrong password and an unknown email get the same refusal', async () => {
  const refusals = await Promise.all([
    signIn('fresh@example.com', 'wrong password'),
    signIn('nobody@example.com', 'a good password'),
    signIn('', ''),
    signIn('fresh@example.com', 'x'.repeat(500)),
  ]);
  for (const r of refusals) {
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error, 'Incorrect email or password');
  }
});

test('the account pauses after 10 wrong passwords, a correct one is then refused, and the emailed code still works', async () => {
  await login(t, 'brute@example.com').then(({ cookie }) => put(cookie, 'the real password'));
  for (let i = 0; i < 10; i++) assert.equal((await signIn('brute@example.com', `guess ${i}`)).statusCode, 401);
  const locked = await signIn('brute@example.com', 'the real password');
  assert.equal(locked.statusCode, 429);

  const viaCode = await login(t, 'brute@example.com');
  assert.equal(viaCode.body.needsPassword, false);

  await t.db.query('UPDATE users SET pw_locked_until = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE email = ?', ['brute@example.com']);
  assert.equal((await signIn('brute@example.com', 'the real password')).statusCode, 200);
  const [[u]] = await t.db.query('SELECT pw_failed_count, pw_locked_until FROM users WHERE email = ?', ['brute@example.com']);
  assert.equal(u.pw_failed_count, 0);
  assert.equal(u.pw_locked_until, null);
});

test('a suspended member cannot sign in with a password', async () => {
  const { cookie } = await login(t, 'suspended@example.com');
  await put(cookie, 'a good password');
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE email = ?', ['suspended@example.com']);
  assert.equal((await signIn('suspended@example.com', 'a good password')).statusCode, 403);
});

test('changing a password needs a recent emailed code, and signs every other session out', async () => {
  const first = await login(t, 'reset@example.com');
  await put(first.cookie, 'the first password');

  const viaPassword = await signIn('reset@example.com', 'the first password');
  const passwordCookie = `sid=${viaPassword.cookies.find((c) => c.name === 'sid').value}`;
  const refused = await put(passwordCookie, 'a different password');
  assert.equal(refused.statusCode, 403, 'a password session alone must not be able to replace the password');

  const viaCode = await login(t, 'reset@example.com');
  assert.equal(viaCode.body.needsPassword, false);
  assert.equal((await put(viaCode.cookie, 'the second password')).statusCode, 200);

  assert.equal((await signIn('reset@example.com', 'the first password')).statusCode, 401);
  assert.equal((await signIn('reset@example.com', 'the second password')).statusCode, 200);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: passwordCookie } })).statusCode, 401, 'other sessions are signed out');
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: viaCode.cookie } })).statusCode, 200, 'the session that reset stays signed in');

  await t.db.query("UPDATE sessions SET otp_at = UTC_TIMESTAMP() - INTERVAL 16 MINUTE WHERE token_hash = SHA2(?, 256)", [viaCode.cookie.slice(4)]);
  assert.equal((await put(viaCode.cookie, 'a third password')).statusCode, 403, 'an old code no longer counts');
});

test('staff sign in with the emailed code only: no password is asked for, set or accepted', async () => {
  const { cookie, body } = await login(t, 'boss@example.com');
  await t.db.query("UPDATE users SET role = 'admin' WHERE email = ?", ['boss@example.com']);
  assert.equal(body.needsPassword, true, 'still a member when the code was entered');
  assert.equal((await me(cookie)).needsPassword, false);
  assert.equal((await put(cookie, 'a good password')).statusCode, 403);

  await t.db.query("UPDATE users SET password_hash = ? WHERE email = ?", [await hashPassword('a good password'), 'boss@example.com']);
  assert.equal((await signIn('boss@example.com', 'a good password')).statusCode, 401);
});

test('an existing member with no password is asked for one on their next code sign-in', async () => {
  await makeUser(t, { email: 'legacy@example.com', username: 'legacy_user' });
  const { cookie, body } = await login(t, 'legacy@example.com');
  assert.equal(body.created, false);
  assert.equal(body.needsPassword, true);
  assert.equal((await put(cookie, 'a good password')).statusCode, 200);
});

test('an account with no password: sign-in emails a code, signs nothing in, and the code sets the password', async () => {
  await makeUser(t, { email: 'nopass@example.com', username: 'nopass_user' });
  const before = t.sent.length;
  const res = await signIn('nopass@example.com', 'anything at all');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().needsPassword, true);
  assert.equal(res.cookies.find((c) => c.name === 'sid'), undefined, 'nothing is signed in before the code');
  assert.equal(t.sent.length, before + 1, 'exactly one code is emailed');
  const mail = t.sent.at(-1);
  assert.equal(mail.to, 'nopass@example.com');

  const code = mail.subject.match(/(\d{6})/)[1];
  const verified = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'nopass@example.com', code } });
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.json().needsPassword, true);
  const cookie = `sid=${verified.cookies.find((c) => c.name === 'sid').value}`;

  assert.equal((await put(cookie, 'a good password')).statusCode, 200);
  assert.equal((await signIn('nopass@example.com', 'a good password')).statusCode, 200);
});

test('a code that has been used cannot be replayed to set a password later', async () => {
  await makeUser(t, { email: 'replay@example.com' });
  await signIn('replay@example.com', 'x');
  const code = t.sent.at(-1).subject.match(/(\d{6})/)[1];
  await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'replay@example.com', code } });
  // Once a code is used it cannot be used again. A new sign-in attempt only sends a fresh code; it never
  // sets a password by itself, so nobody can take over the account with the old one.
  const again = await signIn('replay@example.com', 'hijack attempt');
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().needsPassword, true);
  const r = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'replay@example.com', code } });
  assert.equal(r.statusCode, 400, 'the spent code is refused');
});

test('GET /api/me returns what the profile page shows, and never the password hash', async () => {
  const { cookie } = await login(t, 'profile@example.com');
  await put(cookie, 'a good password');
  const me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.email, 'profile@example.com');
  assert.ok(me.joinedAt, 'joinedAt is returned');
  assert.equal(me.hasPassword, true);
  assert.ok('membership' in me && 'sponsor' in me && 'username' in me);
  assert.ok(!JSON.stringify(me).includes('scrypt'));
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, login, makeUser } from './helpers.js';
import { hashPassword, verifyPassword, passwordProblem } from '../src/lib/password.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const put = (cookie, password) => t.app.inject({ method: 'PUT', url: '/api/me/password', headers: { cookie }, payload: { password } });
const start = (email) => t.app.inject({ method: 'POST', url: '/api/auth/start', payload: { email } });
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

test('password rules: at least 8 characters, a letter and a number, not a common one, not the email address', () => {
  const ok = (pw, email) => assert.equal(passwordProblem(pw, { email }), null, `${pw} should be accepted`);
  const no = (pw, re, email) => assert.match(String(passwordProblem(pw, { email })), re);

  ok('good password1');
  ok('myAlli2026');
  no('x', /at least 8 characters/);
  no('abc1234', /at least 8 characters/, 'seven characters is not enough');
  no('12345678', /at least one letter/);
  no('abcdefgh', /at least one number/);
  no('x'.repeat(129), /at most 128/);
  no('', /Enter a password/);
  no(undefined, /Enter a password/);

  no('password1', /too common/);
  no('Password12', /too common/, 'the check ignores case');
  no('qwerty123', /too common/);
  no('123456789', /at least one letter/, 'digits only fails the letter rule first');
  no('qwertyuiop', /at least one number/);
  no('aaaaaaaa', /at least one number/, 'one repeated letter is also not a password');
  ok('aaaaaaaa1', 'a run of one character plus a digit is accepted: the rule only refuses a password that is entirely one character');
  no('11111111', /at least one letter/);

  // The member's own address is the first thing anyone else would try.
  no('somchai1', /your email address/, 'somchai@example.com');
  no('Somchai@2026', /your email address/, 'somchai@example.com');
  ok('somchai1x9', 'someone.else@example.com', 'another address is fine');
  ok('somchai1x9', null, 'no address to compare against');
});

test('sign-up: the code sign-in says a password is needed, it is set once, and then password sign-in works', async () => {
  const { cookie, body } = await login(t, 'fresh@example.com');
  assert.equal(body.created, true);
  assert.equal(body.needsPassword, true);
  assert.deepEqual([(await me(cookie)).needsPassword, (await me(cookie)).hasPassword], [true, false]);

  assert.equal((await put(cookie, '')).statusCode, 400);
  assert.equal((await put(cookie, 'good password1')).statusCode, 200);
  const after = await me(cookie);
  assert.deepEqual([after.needsPassword, after.hasPassword], [false, true]);

  const res = await signIn('Fresh@Example.com', 'good password1');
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
    signIn('nobody@example.com', 'good password1'),
    signIn('', ''),
    signIn('fresh@example.com', 'x'.repeat(500)),
  ]);
  for (const r of refusals) {
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error, 'Incorrect password. Try again.');
  }
});

test('the password set at sign-up is refused when it is too short or too common', async () => {
  const { cookie } = await login(t, 'weak@example.com');
  for (const [pw, re] of [['x', /at least 8/], ['password12', /too common/], ['12345678', /at least one letter/]]) {
    const r = await put(cookie, pw);
    assert.equal(r.statusCode, 400, pw);
    assert.match(r.json().error, re);
  }
  assert.equal((await me(cookie)).hasPassword, false, 'nothing was saved');
  assert.equal((await put(cookie, 'good password1')).statusCode, 200);
});

test('five wrong passwords lock password sign-in for a while; the emailed code still gets the owner in', async () => {
  await login(t, 'locked@example.com').then(({ cookie }) => put(cookie, 'the real password1'));

  for (let i = 0; i < 4; i++) {
    const r = await signIn('locked@example.com', `guess ${i}1`);
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error, 'Incorrect password. Try again.', 'still an ordinary refusal before the limit');
  }
  const fifth = await signIn('locked@example.com', 'guess 41');
  assert.equal(fifth.statusCode, 401);
  assert.match(fifth.json().error, /Too many wrong passwords/);
  assert.match(fifth.json().error, /15 minutes/);
  assert.equal(fifth.json().reason, 'locked', 'the screen can offer the emailed code');

  // Locked: even the right password is refused, and no session is made.
  const right = await signIn('locked@example.com', 'the real password1');
  assert.equal(right.statusCode, 401);
  assert.equal(right.cookies.find((c) => c.name === 'sid'), undefined);

  const [[row]] = await t.db.query('SELECT pw_failed_count, pw_locked_until FROM users WHERE email = ?', ['locked@example.com']);
  assert.equal(row.pw_failed_count, 5);
  assert.ok(row.pw_locked_until, 'the lock is stamped on the account');

  // The owner is never shut out: the code path is not behind the lock.
  const viaCode = await login(t, 'locked@example.com');
  assert.ok(viaCode.cookie, 'an emailed code still signs in');

  // The lock expires on its own.
  await t.db.query('UPDATE users SET pw_locked_until = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE email = ?', ['locked@example.com']);
  const back = await signIn('locked@example.com', 'the real password1');
  assert.equal(back.statusCode, 200, 'after the lock, the right password works');
  const [[after]] = await t.db.query('SELECT pw_failed_count, pw_locked_until FROM users WHERE email = ?', ['locked@example.com']);
  assert.deepEqual([after.pw_failed_count, after.pw_locked_until], [0, null], 'a good sign-in clears the count');
});

test('a wrong password does not tell the caller whether the account exists or is locked', async () => {
  await login(t, 'quiet@example.com').then(({ cookie }) => put(cookie, 'the quiet strong1'));
  const unknown = await signIn('nobody-at-all@example.com', 'guess 1');
  const wrong = await signIn('quiet@example.com', 'guess 1');
  assert.equal(unknown.json().error, wrong.json().error);
  assert.equal(unknown.json().reason, undefined);
});

test('a suspended member cannot sign in with a password', async () => {
  const { cookie } = await login(t, 'suspended@example.com');
  await put(cookie, 'good password1');
  await t.db.query('UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE email = ?', ['suspended@example.com']);
  assert.equal((await signIn('suspended@example.com', 'good password1')).statusCode, 403);
});

test('changing a password needs a recent emailed code, and signs every other session out', async () => {
  const first = await login(t, 'reset@example.com');
  await put(first.cookie, 'the first strong1');

  const viaPassword = await signIn('reset@example.com', 'the first strong1');
  const passwordCookie = `sid=${viaPassword.cookies.find((c) => c.name === 'sid').value}`;
  const refused = await put(passwordCookie, 'a different strong1');
  assert.equal(refused.statusCode, 403, 'a password session alone must not be able to replace the password');

  const viaCode = await login(t, 'reset@example.com');
  assert.equal(viaCode.body.needsPassword, false);
  assert.equal((await put(viaCode.cookie, 'the second strong1')).statusCode, 200);

  assert.equal((await signIn('reset@example.com', 'the first strong1')).statusCode, 401);
  assert.equal((await signIn('reset@example.com', 'the second strong1')).statusCode, 200);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: passwordCookie } })).statusCode, 401, 'other sessions are signed out');
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: viaCode.cookie } })).statusCode, 200, 'the session that reset stays signed in');

  await t.db.query("UPDATE sessions SET otp_at = UTC_TIMESTAMP() - INTERVAL 16 MINUTE WHERE token_hash = SHA2(?, 256)", [viaCode.cookie.slice(4)]);
  assert.equal((await put(viaCode.cookie, 'a third strong1')).statusCode, 403, 'an old code no longer counts');
});

test('staff can set a password and sign in with it; the first password needs a fresh emailed code, and sign-ins are audited', async () => {
  await makeUser(t, { email: 'boss@example.com', username: 'the_boss' });
  await t.db.query("UPDATE users SET role = 'admin' WHERE email = 'boss@example.com'");
  const first = await login(t, 'boss@example.com');
  assert.equal(first.body.needsPassword, true, 'staff are asked for a password after the code, like members');
  assert.equal((await me(first.cookie)).needsPassword, true);

  // The first staff password opens the back office, so it needs an emailed code from the last few minutes.
  await t.db.query("UPDATE sessions SET otp_at = UTC_TIMESTAMP() - INTERVAL 16 MINUTE WHERE token_hash = SHA2(?, 256)", [first.cookie.slice(4)]);
  assert.equal((await put(first.cookie, 'good password1')).statusCode, 403, 'a stale session cannot add a staff password');
  const fresh = await login(t, 'boss@example.com');
  const viaAuth = (cookie, password) => t.app.inject({ method: 'PUT', url: '/api/auth/password', headers: { cookie }, payload: { password } });
  assert.equal((await viaAuth(fresh.cookie, 'good password1')).statusCode, 200, 'the back office host sets it through /api/auth/password');
  assert.equal((await t.app.inject({ method: 'PUT', url: '/api/auth/password', payload: { password: 'x' } })).statusCode, 401);

  assert.deepEqual((await start('boss@example.com')).json(), { ok: true, method: 'password' });
  assert.equal((await signIn('boss@example.com', 'wrong')).statusCode, 401);
  const res = await signIn('boss@example.com', 'good password1');
  assert.equal(res.statusCode, 200);
  const cookie = `sid=${res.cookies.find((c) => c.name === 'sid').value}`;
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/admin/settings', headers: { cookie } })).statusCode, 200, 'a password session is a working back-office session');

  const [rows] = await t.db.query("SELECT details FROM audit_log WHERE action = 'staff.signin' AND actor_id = (SELECT id FROM users WHERE email = 'boss@example.com') ORDER BY id DESC LIMIT 1");
  assert.match(JSON.stringify(rows[0].details), /password/, 'the password sign-in is in the audit log');
});

test('an existing member with no password is asked for one on their next code sign-in', async () => {
  await makeUser(t, { email: 'legacy@example.com', username: 'legacy_user' });
  const { cookie, body } = await login(t, 'legacy@example.com');
  assert.equal(body.created, false);
  assert.equal(body.needsPassword, true);
  assert.equal((await put(cookie, 'good password1')).statusCode, 200);
});

test('an account with no password: the first step emails a code, and /login signs nothing in and sends nothing', async () => {
  await makeUser(t, { email: 'nopass@example.com', username: 'nopass_user' });
  const before = t.sent.length;

  const direct = await signIn('nopass@example.com', 'anything at all');
  assert.equal(direct.statusCode, 401);
  assert.equal(direct.cookies.find((c) => c.name === 'sid'), undefined);
  assert.equal(t.sent.length, before, '/login never sends a code');

  const step = await start('nopass@example.com');
  assert.equal(step.statusCode, 200);
  assert.equal(step.json().method, 'code');
  assert.equal(t.sent.length, before + 1, 'exactly one code is emailed');
  const mail = t.sent.at(-1);
  assert.equal(mail.to, 'nopass@example.com');

  const code = mail.subject.match(/(\d{6})/)[1];
  const verified = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'nopass@example.com', code } });
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.json().needsPassword, true);
  const cookie = `sid=${verified.cookies.find((c) => c.name === 'sid').value}`;

  assert.equal((await put(cookie, 'good password1')).statusCode, 200);
  assert.equal((await signIn('nopass@example.com', 'good password1')).statusCode, 200);
  assert.equal((await start('nopass@example.com')).json().method, 'password', 'now the password screen comes first');
});

test('skipping the password: the member stays signed in without one and is asked again at the next code sign-in', async () => {
  const first = await login(t, 'skipper@example.com');
  assert.equal(first.body.needsPassword, true);
  assert.equal((await me(first.cookie)).hasPassword, false, 'nothing was set');
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me/transactions', headers: { cookie: first.cookie } })).statusCode, 200, 'the session works without a password');
  assert.equal((await start('skipper@example.com')).json().method, 'code');
  const second = await login(t, 'skipper@example.com');
  assert.equal(second.body.needsPassword, true, 'asked again');
});

test('a code that has been used cannot be replayed to set a password later', async () => {
  await makeUser(t, { email: 'replay@example.com' });
  await start('replay@example.com');
  const code = t.sent.at(-1).subject.match(/(\d{6})/)[1];
  await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'replay@example.com', code } });
  const r = await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'replay@example.com', code } });
  assert.equal(r.statusCode, 400, 'the spent code is refused');
});

test('the first step sends a member with a password to the password screen, and everyone else a code', async () => {
  await makeUser(t, { email: 'has-pw@example.com', username: 'has_pw' });
  await put((await login(t, 'has-pw@example.com')).cookie, 'good password1');
  const before = t.sent.length;
  assert.deepEqual((await start('Has-PW@example.com')).json(), { ok: true, method: 'password' });
  assert.equal(t.sent.length, before, 'no code for a member with a password');

  const fresh = (await start('brand-new@example.com')).json();
  assert.equal(fresh.method, 'code');
  assert.equal(t.sent.length, before + 1);

  await t.db.query("UPDATE users SET role = 'admin' WHERE email = 'has-pw@example.com'");
  assert.equal((await start('has-pw@example.com')).json().method, 'password', 'staff with a password get the password screen too');
  await t.db.query("UPDATE users SET password_hash = NULL WHERE email = 'has-pw@example.com'");
  assert.equal((await start('has-pw@example.com')).json().method, 'code', 'staff without one get the emailed code');
  assert.equal((await start('not an email')).statusCode, 400);
});

test('resend is rate limited: a second code too soon is refused with the seconds to wait', async () => {
  t.cfg.resendSeconds = 60;
  try {
    assert.equal((await start('cooldown@example.com')).json().resendIn, 60);
    const again = await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email: 'cooldown@example.com' } });
    assert.equal(again.statusCode, 429);
    assert.ok(again.json().retryAfter > 0 && again.json().retryAfter <= 60);
    const other = await start('someone-else@example.com');
    assert.equal(other.statusCode, 200, 'another address is not held up');

    // Once the code has been used, nothing is waiting: "Forget Password?" can send a new one straight away.
    const code = t.sent.filter((m) => m.to === 'cooldown@example.com').at(-1).subject.match(/(\d{6})/)[1];
    await t.app.inject({ method: 'POST', url: '/api/auth/verify', payload: { email: 'cooldown@example.com', code } });
    const next = await t.app.inject({ method: 'POST', url: '/api/auth/request-code', payload: { email: 'cooldown@example.com' } });
    assert.equal(next.statusCode, 200, 'a used code does not hold up the next one');
  } finally { t.cfg.resendSeconds = 0; }
});

test('GET /api/me returns what the profile page shows, and never the password hash', async () => {
  const { cookie } = await login(t, 'profile@example.com');
  await put(cookie, 'good password1');
  const me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.email, 'profile@example.com');
  assert.ok(me.joinedAt, 'joinedAt is returned');
  assert.equal(me.hasPassword, true);
  assert.ok('membership' in me && 'sponsor' in me && 'username' in me);
  assert.ok(!JSON.stringify(me).includes('scrypt'));
});

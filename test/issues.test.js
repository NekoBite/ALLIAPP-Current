import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin } from './helpers.js';
import { recordError } from '../src/services/errorLog.js';
import { resetForLaunch } from '../src/services/reset.js';

let t; let staff; let other; let member; let memberId;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

before(async () => {
  t = await setup();
  await makeUser(t, { email: 'staff@x.com', username: 'staff' });
  await makeUser(t, { email: 'other@x.com', username: 'other' });
  memberId = await makeUser(t, { email: 'member@x.com', username: 'member1' });
  staff = (await staffLogin(t, 'staff@x.com', { permissions: ['members.reports', 'audit.view'] })).cookie;
  other = (await staffLogin(t, 'other@x.com', { permissions: ['members.view'] })).cookie;
  member = (await login(t, 'member@x.com')).cookie;
});
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
const send = (payload, cookie = member) => req('POST', '/api/me/issues', cookie, payload);

test('a member reports a problem with a screenshot; only permitted staff can read it', async () => {
  await recordError(t.db, { context: 'POST /api/me/membership', err: new Error('boom'), userId: memberId });
  const res = await send({
    message: 'My balance is wrong', screen: '/wallet?x=1', platform: 'web', version: '0.1.0', device: 'Test browser',
    screenshot: PNG.toString('base64'), recentErrors: [{ at: new Date().toISOString(), what: 'POST /api/me/x 500 for bob@example.com' }],
  });
  assert.equal(res.statusCode, 200);
  const { id } = res.json();

  assert.equal((await req('GET', '/api/admin/issues', member)).statusCode, 403);
  assert.equal((await req('GET', '/api/admin/issues', other)).statusCode, 403);
  assert.equal((await req('GET', `/api/admin/issues/${id}/screenshot`, other)).statusCode, 403);
  const list = (await req('GET', '/api/admin/issues', staff)).json();
  assert.equal(list.fresh, 1);
  assert.equal(list.rows[0].screen, '/wallet');
  const one = (await req('GET', `/api/admin/issues/${id}`, staff)).json();
  assert.equal(one.report.email, 'member@x.com');
  assert.equal(one.report.recent_errors[0].what, 'POST /api/me/x 500 for bo***@example.com');
  assert.equal(one.errors[0].message, 'boom');
  const shot = await req('GET', `/api/admin/issues/${id}/screenshot`, staff);
  assert.equal(shot.headers['content-type'], 'image/png');
  assert.equal(shot.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(shot.rawPayload, PNG);
});

test('a reply reaches the member as a notification and an email, and the status can be changed', async () => {
  const [row] = (await req('GET', '/api/admin/issues', staff)).json().rows;
  assert.equal((await req('POST', `/api/admin/issues/${row.id}/reply`, staff, { body: '  ' })).statusCode, 400);
  assert.equal((await req('POST', `/api/admin/issues/${row.id}/reply`, staff, { body: 'We fixed it.' })).statusCode, 200);
  const one = (await req('GET', `/api/admin/issues/${row.id}`, staff)).json();
  assert.equal(one.report.status, 'investigating');
  assert.equal(one.replies[0].staff, 'staff@x.com');
  const [[n]] = await t.db.query("SELECT body FROM notifications WHERE user_id = ? AND kind = 'support'", [memberId]);
  assert.equal(n.body, 'We fixed it.');
  const [[mail]] = await t.db.query('SELECT COUNT(*) AS n FROM email_outbox WHERE user_id = ?', [memberId]);
  assert.equal(Number(mail.n), 1);
  assert.equal((await req('POST', `/api/admin/issues/${row.id}/status`, staff, { status: 'gone' })).statusCode, 400);
  assert.equal((await req('POST', `/api/admin/issues/${row.id}/status`, staff, { status: 'resolved' })).statusCode, 200);
  assert.equal((await req('GET', '/api/admin/issues', staff)).json().total, 0);
  assert.equal((await req('GET', '/api/admin/issues?status=resolved', staff)).json().total, 1);
});

test('what is refused: signed out, too short, not a picture, and too many', async () => {
  assert.equal((await send({ message: 'hello there' }, null)).statusCode, 401);
  assert.equal((await send({ message: 'no' })).statusCode, 400);
  const html = Buffer.from('<script>alert(1)</script>').toString('base64');
  assert.equal((await send({ message: 'with a fake picture', screenshot: html })).statusCode, 400);
  const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]).toString('base64');
  assert.equal((await send({ message: 'with a huge picture', screenshot: big })).statusCode, 400);
  await t.db.query(
    `INSERT INTO issue_reports (user_id, message, screen, platform, recent_errors, created_at)
     SELECT ?, 'earlier', '/', 'web', '[]', UTC_TIMESTAMP() FROM seq_1_to_5`, [memberId],
  );
  assert.equal((await send({ message: 'one more' })).statusCode, 429);
});

test('the pre-launch reset removes a member with their reports', async () => {
  await resetForLaunch(t.db, { confirm: true });
  const [[r]] = await t.db.query('SELECT COUNT(*) AS n FROM issue_reports');
  assert.equal(Number(r.n), 0);
});

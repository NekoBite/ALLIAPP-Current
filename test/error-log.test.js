import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin } from './helpers.js';
import { recordError, recordResult, recordingLog, pruneErrors, redact } from '../src/services/errorLog.js';

let t; let staff; let member;
before(async () => {
  t = await setup();
  await makeUser(t, { email: 'staff@x.com', username: 'staff' });
  await makeUser(t, { email: 'member@x.com', username: 'member1' });
  staff = (await staffLogin(t, 'staff@x.com', { permissions: ['audit.view'] })).cookie;
  member = (await login(t, 'member@x.com')).cookie;
});
after(async () => { await t.close(); });

const req = (method, url, cookie) => t.app.inject({ method, url, headers: cookie ? { cookie } : {} });
const list = async (qs = '') => (await req('GET', `/api/admin/errors${qs}`, staff)).json();

test('a server error is recorded once per problem, with who hit it, and members cannot read it', async () => {
  const query = t.db.query;
  t.db.query = function (sql, ...rest) {
    if (/FROM notifications/i.test(sql)) return Promise.reject(new Error('Table is broken at row 7'));
    return query.call(this, sql, ...rest);
  };
  try {
    for (let i = 0; i < 2; i += 1) assert.equal((await req('GET', '/api/me/notifications?secret=1', member)).statusCode, 500);
  } finally { t.db.query = query; }

  const r = await list();
  assert.equal(r.open, 1);
  assert.equal(r.rows[0].context, 'GET /api/me/notifications');
  assert.equal(r.rows[0].occurrences, 2);
  assert.equal(r.rows[0].user, 'member@x.com');
  assert.match(r.rows[0].detail, /Table is broken/);
  assert.equal((await req('GET', '/api/admin/errors', member)).statusCode, 403);
  assert.equal((await req('GET', '/api/admin/errors')).statusCode, 401);
});

test('a refused request is not an error', async () => {
  assert.equal((await req('GET', '/api/me/notifications')).statusCode, 401);
  assert.equal((await list()).open, 1);
});

test('resolving is audited, and the problem opens again when it recurs', async () => {
  const fail = () => recordError(t.db, { source: 'deposits', context: 'deposit scan', err: new Error('block 123 refused') });
  await fail();
  const [row] = (await list('?source=deposits')).rows;
  assert.equal((await req('POST', `/api/admin/errors/${row.id}/resolve`, member)).statusCode, 403);
  assert.equal((await req('POST', `/api/admin/errors/${row.id}/resolve`, staff)).statusCode, 200);
  assert.equal((await req('POST', `/api/admin/errors/${row.id}/resolve`, staff)).statusCode, 404);
  assert.equal((await list('?source=deposits')).total, 0);
  assert.equal((await list('?source=deposits&status=resolved')).rows[0].resolved_by, 'staff@x.com');
  const [[a]] = await t.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'errors.resolve'");
  assert.equal(a.n, 1);

  await fail();
  const again = (await list('?source=deposits')).rows[0];
  assert.equal(again.id, row.id);
  assert.equal(again.occurrences, 2);
});

test('treasury worker results and library logs are recorded only when something is wrong', async () => {
  await recordResult(t.db, 'sweep', { action: 'swept', id: 1 });
  await recordResult(t.db, 'sweep', { action: 'stuck', id: 2, error: 'nonce too low' });
  await recordResult(t.db, 'withdrawal', { action: 'insufficient', id: 3, message: 'The hot wallet needs more USDT' });
  const rows = (await list('?source=payouts')).rows;
  assert.deepEqual(rows.map((r) => r.level).sort(), ['error', 'warn']);

  const quiet = { info() {}, warn() {}, error() {} };
  recordingLog(t.db, 'web', 'reading the chain', quiet).warn({ err: 'timeout' }, 'chain read failed');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await list('?q=chain read')).rows[0].message, 'chain read failed: timeout');
});

test('secrets, URL keys and email addresses are removed before saving', () => {
  process.env.SMTP_URL = 'smtp://bob:hunter2hunter2@mail.example.com:587';
  try {
    const out = redact(`request to https://bsc.example.com/v1/abc123KEY?k=1 failed; ${process.env.SMTP_URL}; password: s3cretpass; alice@example.com`);
    for (const secret of ['abc123KEY', 'hunter2', 's3cretpass', 'alice@']) assert.ok(!out.includes(secret), `${secret} in ${out}`);
    assert.match(out, /https:\/\/bsc\.example\.com\/…/);
    assert.match(out, /al\*\*\*@example\.com/);
  } finally { delete process.env.SMTP_URL; }
});

const report = (payload, cookie) => t.app.inject({ method: 'POST', url: '/api/client-errors', headers: cookie ? { cookie } : {}, payload });

test('the member app can report an error, signed in or not; it is cut to size and cleaned', async () => {
  const key = `0x${'ab'.repeat(32)}`;
  const body = {
    message: `boom with ${key} for bob@example.com`, kind: 'render', platform: 'web', version: '0.1.0', screen: '/r/somebody?x=1',
    stack: 'Error: boom\n at f (https://alliapp.io/_expo/static/js/web/entry-abc.js:1:234)',
  };
  assert.equal((await report(body, member)).statusCode, 204);
  assert.equal((await report({ message: 'x', platform: '<img>', kind: 'handled' })).statusCode, 204);
  assert.equal((await report({ nothing: true })).statusCode, 204);
  assert.equal((await report({ message: 'y'.repeat(20_000) })).statusCode, 413);
  const rows = (await list('?source=app')).rows;
  assert.equal(rows.length, 2);
  const first = rows.find((r) => r.level === 'error');
  assert.equal(first.context, 'web /r/[code]');
  assert.equal(first.user, 'member@x.com');
  assert.match(first.message, /^Screen failed to draw: boom with \[hex\] for bo\*\*\*@example\.com$/);
  assert.match(first.detail, /App version 0\.1\.0\n.*\n at f \(\/_expo\/static\/js\/web\/entry-abc\.js:1:234\)/);
  assert.equal(rows.find((r) => r.level === 'warn').context, 'unknown /');
});

test('one address cannot report without limit', async () => {
  let last;
  for (let i = 0; i < 25; i += 1) last = await report({ message: 'again' });
  assert.equal(last.statusCode, 429);
});

test('a flood of app reports does not push out server errors', async () => {
  await t.db.query(
    `INSERT INTO error_logs (fingerprint, source, level, context, message)
     SELECT SHA2(CONCAT('flood', seq), 256), 'app', 'error', 'web /', 'flood' FROM seq_1_to_600`,
  );
  const [[before]] = await t.db.query("SELECT COUNT(*) AS n FROM error_logs WHERE source <> 'app'");
  await pruneErrors(t.db);
  const [[app]] = await t.db.query("SELECT COUNT(*) AS n FROM error_logs WHERE source = 'app'");
  const [[after]] = await t.db.query("SELECT COUNT(*) AS n FROM error_logs WHERE source <> 'app'");
  assert.equal(Number(app.n), 500);
  assert.equal(after.n, before.n);
});

test('old entries are pruned', async () => {
  await t.db.query("UPDATE error_logs SET last_seen_at = UTC_TIMESTAMP() - INTERVAL 91 DAY WHERE source = 'payouts'");
  await pruneErrors(t.db);
  assert.equal((await list('?source=payouts&status=all')).total, 0);
});

test('recording never throws, even without a database', async () => {
  const broken = { query: async () => { throw new Error('gone'); } };
  await recordError(broken, { context: 'x', err: new Error('y') });
});

test('with tech operators named, only they see error logs: other superadmins do not', async () => {
  await makeUser(t, { email: 'owner@x.com', username: 'owner' });
  const boss = (await staffLogin(t, 'owner@x.com', { role: 'superadmin' })).cookie;
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE email = 'owner@x.com'");
  const id = (await list('?status=all')).rows[0].id;
  const status = async (cookie) => (await req('GET', '/api/admin/errors', cookie)).statusCode;
  const flag = async (cookie) => (await req('GET', '/api/admin/me', cookie)).json().errorLogs;
  assert.equal(await status(boss), 200);
  t.cfg.techOperators = ['staff@x.com', 'member@x.com'];
  try {
    assert.equal(await status(boss), 403);
    assert.equal((await req('POST', `/api/admin/errors/${id}/resolve`, boss)).statusCode, 403);
    assert.equal(await flag(boss), false);
    assert.equal(await status(staff), 200);
    assert.equal(await flag(staff), true);
    assert.equal(await status(member), 403); // named, but not staff
    assert.equal(await status(null), 401);
  } finally {
    t.cfg.techOperators = [];
  }
});

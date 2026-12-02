import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, staffLogin } from './helpers.js';

let t;
let boss;
before(async () => {
  t = await setup();
  await makeUser(t, { email: 'bulk-boss@x.com', username: 'bulkboss' });
  boss = await staffLogin(t, 'bulk-boss@x.com', { role: 'superadmin' });
});
after(async () => { await t.close(); });

const bulk = (body, { key = `k-${Math.random().toString(36).slice(2)}`, cookie = boss.cookie } = {}) =>
  t.app.inject({ method: 'POST', url: '/api/admin/run-cycles/bulk', headers: { cookie, 'idempotency-key': key }, payload: body });
const cycles = async (id) => (await t.db.query('SELECT run_cycles FROM users WHERE id = ?', [id]))[0][0].run_cycles;

test('gives every chosen member the run cycles, each with their own history entry and the note', async () => {
  const a = await makeUser(t, { email: 'bulk-a@x.com', username: 'bulka' });
  const b = await makeUser(t, { email: 'bulk-b@x.com', username: 'bulkb' });
  const [ba, bb] = [await cycles(a), await cycles(b)];
  const r = await bulk({ userIds: [a, b], change: 5, reason: 'Launch week promo', note: 'Launch week bonus' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual({ ...r.json(), batchId: undefined }, { batchId: undefined, change: 5, members: 2, skipped: 0, repeated: false });
  assert.equal(await cycles(a), ba + 5);
  assert.equal(await cycles(b), bb + 5);

  const [entries] = await t.db.query("SELECT user_id, amount, balance_after, reason, note, batch_id FROM run_cycle_entries WHERE batch_id = ? ORDER BY user_id", [r.json().batchId]);
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.amount === 5 && e.note === 'Launch week bonus' && e.reason === 'Launch week promo'));
  assert.equal(entries[0].balance_after, ba + 5);

  // The member sees it in their own history, with the note and without the internal reason.
  const { cookie } = await login(t, 'bulk-a@x.com');
  const mine = (await t.app.inject({ method: 'GET', url: '/api/me/run-cycles', headers: { cookie } })).json();
  assert.equal(mine[0].kind, 'admin_adjustment');
  assert.equal(mine[0].amount, 5);
  assert.equal(mine[0].note, 'Launch week bonus');
  assert.equal(mine[0].reason, undefined);

  const [[logged]] = await t.db.query("SELECT details FROM audit_log WHERE action = 'members.bulk_adjust_run_cycles' ORDER BY id DESC LIMIT 1");
  const details = typeof logged.details === 'string' ? JSON.parse(logged.details) : logged.details;
  assert.equal(details.members, 2);
  assert.equal(details.reason, 'Launch week promo');
});

test('skips suspended accounts and staff, and says how many', async () => {
  const ok = await makeUser(t, { email: 'bulk-ok@x.com' });
  const sus = await makeUser(t, { email: 'bulk-sus@x.com' });
  await t.db.query("UPDATE users SET suspended_at = UTC_TIMESTAMP(), suspended_reason = 'test' WHERE id = ?", [sus]);
  const [[staff]] = await t.db.query("SELECT id FROM users WHERE email = 'bulk-boss@x.com'");
  const before = { sus: await cycles(sus), staff: await cycles(staff.id) };
  const r = await bulk({ userIds: [ok, sus, staff.id, 99999999], change: 2, reason: 'Skip test' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().members, 1);
  assert.equal(r.json().skipped, 3);
  assert.equal(await cycles(sus), before.sus);
  assert.equal(await cycles(staff.id), before.staff);
});

test('the same request key gives the run cycles once, however many times it arrives', async () => {
  const m = await makeUser(t, { email: 'bulk-twice@x.com' });
  const start = await cycles(m);
  const first = await bulk({ userIds: [m], change: 3, reason: 'Double click' }, { key: 'same-key-1' });
  const second = await bulk({ userIds: [m], change: 3, reason: 'Double click' }, { key: 'same-key-1' });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().repeated, true);
  assert.equal(second.json().batchId, first.json().batchId);
  assert.equal(await cycles(m), start + 3);
});

test('a dry run only counts who would get them and writes nothing', async () => {
  const m = await makeUser(t, { email: 'bulk-dry@x.com' });
  const start = await cycles(m);
  const r = await bulk({ userIds: [m], change: 4, reason: 'Preview', dryRun: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { batchId: null, change: 4, members: 1, skipped: 0, repeated: false });
  assert.equal(await cycles(m), start);
});

test('"everyone matching this search" uses the Members search filter', async () => {
  const a = await makeUser(t, { email: 'promo-1@x.com', username: 'promo_one' });
  const b = await makeUser(t, { email: 'promo-2@x.com', username: 'promo_two' });
  const other = await makeUser(t, { email: 'notpromo@x.com', username: 'someone' });
  const [sa, sb, so] = [await cycles(a), await cycles(b), await cycles(other)];
  const r = await bulk({ filter: { q: 'promo_' }, change: 1, reason: 'Promo group' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().members, 2);
  assert.equal(await cycles(a), sa + 1);
  assert.equal(await cycles(b), sb + 1);
  assert.equal(await cycles(other), so);
  const [[batch]] = await t.db.query('SELECT target FROM run_cycle_batches WHERE id = ?', [r.json().batchId]);
  assert.deepEqual(JSON.parse(batch.target), { by: 'filter', filter: { q: 'promo_', status: '', from: '', to: '', tier: '' } });
});

test('needs the run-cycles permission', async () => {
  const m = await makeUser(t, { email: 'bulk-perm-target@x.com' });
  await makeUser(t, { email: 'bulk-viewer@x.com' });
  const viewer = await staffLogin(t, 'bulk-viewer@x.com', { permissions: ['members.view'] });
  const r = await bulk({ userIds: [m], change: 1, reason: 'No' }, { cookie: viewer.cookie });
  assert.equal(r.statusCode, 403);
});

test('refuses a bad change, a missing reason, no members, or a missing request key', async () => {
  const m = await makeUser(t, { email: 'bulk-bad@x.com' });
  for (const change of [0, -1, 1.5, '5', 100000]) {
    assert.equal((await bulk({ userIds: [m], change, reason: 'x' })).statusCode, 400, `change ${change}`);
  }
  assert.equal((await bulk({ userIds: [m], change: 1, reason: '  ' })).statusCode, 400, 'no reason');
  assert.equal((await bulk({ userIds: [], change: 1, reason: 'x' })).statusCode, 400, 'no members');
  const noKey = await t.app.inject({ method: 'POST', url: '/api/admin/run-cycles/bulk', headers: { cookie: boss.cookie }, payload: { userIds: [m], change: 1, reason: 'x' } });
  assert.equal(noKey.statusCode, 400, 'no request key');
});

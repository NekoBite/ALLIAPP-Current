import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance } from './helpers.js';
import { withTx } from '../src/db.js';
import { toUnits } from '../src/lib/money.js';
import { post } from '../src/services/ledger.js';
import { buyMembership } from '../src/services/purchase.js';
import { startRun, finishRun } from '../src/services/runs.js';
import { resetForLaunch } from '../src/services/reset.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const one = async (sql, args) => (await t.db.query(sql, args))[0][0];
const count = async (sql, args) => Number((await one(sql, args)).n);

/** Every foreign key in the schema has no row pointing at a missing row. */
async function orphans() {
  const [fks] = await t.db.query(
    `SELECT TABLE_NAME AS tb, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc
       FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
  );
  const out = [];
  for (const f of fks) {
    const n = await count(`SELECT COUNT(*) AS n FROM \`${f.tb}\` x LEFT JOIN \`${f.rt}\` y ON y.\`${f.rc}\` = x.\`${f.col}\` WHERE x.\`${f.col}\` IS NOT NULL AND y.\`${f.rc}\` IS NULL`);
    if (n) out.push(`${f.tb}.${f.col}: ${n}`);
  }
  return out;
}

test('reset for launch: keeps staff and the named members, deletes everyone else and all that is theirs', async () => {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, commissionLevels: [{ type: 'percent', value: '20' }] } });
  const admin = await makeUser(t, { email: 'boss@x.com', username: 'boss' });
  await t.db.query("UPDATE users SET role = 'superadmin' WHERE id = ?", [admin]);
  const khomsan = await makeUser(t, { email: 'keep.one@x.com', username: 'keepone', activeDays: 30 }); // a member, so commission is paid
  const tester = await makeUser(t, { email: 'keep.two@x.com', username: 'keeptwo', sponsorId: khomsan });

  // Members with a history: under the kept member, a purchase that paid them commission, a run, a session.
  const a = await makeUser(t, { email: 'gone.a@x.com', username: 'gonea', sponsorId: khomsan, balance: '50' });
  await buyMembership(t.db, { userId: a });
  const b = await makeUser(t, { email: 'gone.b@x.com', username: 'goneb', sponsorId: a });
  await t.db.query('UPDATE users SET sponsor_id = ? WHERE id = ?', [b, tester]); // a kept member under a deleted one
  // A transfer from a deleted member to a kept one, with the ALLI entry it made on the kept side.
  const [tr] = await t.db.query("INSERT INTO transfers (from_user_id, to_user_id, currency, amount, to_address) VALUES (?, ?, 'ALLI', 5, ?)", [a, tester, `0x${'12'.repeat(20)}`]);
  await t.db.query("INSERT INTO alli_entries (user_id, kind, amount, balance_after, transfer_id) VALUES (?, 'transfer_in', 5, 5, ?)", [tester, tr.insertId]);
  await login(t, 'gone.c@x.com'); // signs in: a session and login code
  const c = Number((await one("SELECT id FROM users WHERE email = 'gone.c@x.com'")).id);
  await t.db.query('UPDATE users SET run_cycles = 5, membership_expires_at = UTC_TIMESTAMP() + INTERVAL 5 DAY WHERE id = ?', [c]);
  const run = await startRun(t.ctx, c, {});
  await finishRun(t.ctx, c, run.runId, { steps: 0 });
  const khomsanBefore = await balance(t, khomsan);
  assert.ok(toUnits(khomsanBefore) > 0n, 'the kept member earned commission from a deleted member');

  // A deleted member who still holds money blocks a real run unless forced.
  const rich = await makeUser(t, { email: 'gone.rich@x.com', username: 'gonerich' });
  await withTx(t.db, (conn) => post(conn, { userId: rich, amount: toUnits('12'), kind: 'deposit' }));

  // Dry run: reports, changes nothing.
  const dry = await resetForLaunch(t.db, { keepEmails: ['Keep.One@x.com', 'keep.two@x.com', 'nobody@x.com'] });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.missingKeepEmails, ['nobody@x.com']);
  assert.deepEqual(dry.kept.map((k) => k.email).sort(), ['boss@x.com', 'keep.one@x.com', 'keep.two@x.com']);
  assert.ok(dry.deleteUsers >= 4);
  assert.deepEqual(dry.blocked.map((x) => x.email).filter((e) => e.startsWith('gone.')).sort(), ['gone.a@x.com', 'gone.rich@x.com']);
  assert.ok(Number(dry.keptCommissionFromDeleted.usdt) > 0);
  assert.ok(await one("SELECT id FROM users WHERE email = 'gone.a@x.com'"), 'a dry run deletes nothing');

  // Confirmed but not forced: refused, nothing changed.
  await assert.rejects(resetForLaunch(t.db, { keepEmails: ['keep.one@x.com', 'keep.two@x.com'], confirm: true }), /--force/);
  assert.ok(await one("SELECT id FROM users WHERE email = 'gone.rich@x.com'"));

  // Confirmed and forced.
  const done = await resetForLaunch(t.db, { keepEmails: ['keep.one@x.com', 'keep.two@x.com'], confirm: true, force: true });
  assert.equal(done.dryRun, false);
  const [left] = await t.db.query('SELECT email FROM users ORDER BY email');
  assert.deepEqual(left.map((u) => u.email), ['boss@x.com', 'keep.one@x.com', 'keep.two@x.com']);
  for (const id of [a, b, c, rich]) {
    for (const table of ['ledger_entries', 'balances', 'purchases', 'runs', 'run_cycle_entries', 'sessions', 'notifications']) {
      assert.equal(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [id]), 0, `${table} for ${id}`);
    }
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM login_codes WHERE email = 'gone.c@x.com'"), 0);
  // The kept member keeps their balance; the one under a deleted sponsor now has none.
  assert.equal(await balance(t, khomsan), khomsanBefore);
  assert.equal((await one('SELECT sponsor_id FROM users WHERE id = ?', [tester])).sponsor_id, null);
  assert.deepEqual(await orphans(), [], 'no row points at a deleted one');
  assert.ok(await one("SELECT id FROM audit_log WHERE action = 'users.reset_for_launch'"));

  // Run again: nothing left to delete.
  const again = await resetForLaunch(t.db, { keepEmails: ['keep.one@x.com', 'keep.two@x.com'], confirm: true });
  assert.equal(again.deleteUsers, 0);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { setup, makeUser, login, staffLogin } from './helpers.js';
import { buyMembership, buyExtraRuns } from '../src/services/purchase.js';
import { creditDeposit } from '../src/services/deposits.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { sendOutbox, remindExpiring, maskEmail } from '../src/services/notify.js';
import { codeEmail, noticeEmail } from '../src/lib/emails.js';
import { toUnits } from '../src/lib/money.js';

let t;
let n = 0;
const notes = async (userId) => (await t.db.query('SELECT * FROM notifications WHERE user_id = ? ORDER BY id', [userId]))[0];
const outbox = async (email) => (await t.db.query('SELECT * FROM email_outbox WHERE to_email = ? ORDER BY id', [email]))[0];
const mk = async (opts = {}) => {
  n += 1;
  const email = opts.email ?? `n${n}@x.com`;
  const id = await makeUser(t, { email, username: opts.username ?? `note_${n}`, ...opts, email });
  return { id, email };
};

before(async () => {
  t = await setup();
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, {
    config: { ...config, membershipPrice: '25', extraRunPrice: '1', commissionLevels: [{ type: 'percent', value: '20' }, { type: 'percent', value: '5' }] },
    actorId: null,
  });
});
after(async () => { await t.close(); });

test('a sign-up with an invite link tells the sponsor, in the app and by email, without giving out the address', async () => {
  const sponsor = await mk({ username: 'inviter' });
  await login(t, 'friend.of.inviter@x.com', 'inviter');
  const [note] = await notes(sponsor.id);
  assert.equal(note.kind, 'team_signup');
  assert.match(note.body, /f\*+@x\.com just joined ALLI APP with your invite link/);
  assert.equal(note.link, '/referrals/run');
  assert.equal((await outbox(sponsor.email)).length, 1);
  assert.equal(maskEmail('ab@x.com'), 'a**@x.com');
});

test('a membership: a receipt for the buyer, commission for active uplines, "you missed it" for a lapsed one', async () => {
  const gen2 = await mk({ activeDays: null });
  const gen1 = await mk({ sponsorId: gen2.id, activeDays: 30 });
  const buyer = await mk({ sponsorId: gen1.id, balance: '30' });
  await buyMembership(t.db, { userId: buyer.id });

  const [receipt] = (await notes(buyer.id)).filter((x) => x.kind === 'membership');
  assert.match(receipt.title, /Membership active until/);
  assert.match(receipt.body, /You paid 25 USDT/);

  const [c] = (await notes(gen1.id)).filter((x) => x.kind === 'commission');
  assert.equal(c.title, 'You earned 5 USDT');
  assert.match(c.body, new RegExp(`@note_${n} \\(Gen 1 in your team\\) bought a membership`));

  const [missed] = (await notes(gen2.id)).filter((x) => x.kind === 'missed_commission');
  assert.equal(missed.title, 'You missed 1.25 USDT');
  assert.match(missed.body, /your membership is not active/);
  assert.ok((await outbox(gen1.email)).some((e) => /You earned 5 USDT/.test(e.subject)));
});

test('commission on extra runs is in the app only; members who turned emails off still get their money emails', async () => {
  const up = await mk({ activeDays: 30 });
  const buyer = await mk({ sponsorId: up.id, activeDays: 30, balance: '10' });
  await buyExtraRuns(t.db, { userId: buyer.id, quantity: 5 });
  const [c] = (await notes(up.id)).filter((x) => x.kind === 'commission');
  assert.match(c.body, /bought 5 extra runs/);
  assert.equal((await outbox(up.email)).filter((e) => /You earned/.test(e.subject)).length, 0, 'not emailed');

  await t.db.query('UPDATE users SET email_notifications = 0 WHERE id = ?', [up.id]);
  const buyer2 = await mk({ sponsorId: up.id, balance: '30' });
  await buyMembership(t.db, { userId: buyer2.id });
  assert.equal((await outbox(up.email)).filter((e) => /You earned/.test(e.subject)).length, 0, 'commission emails are off');
  await creditDeposit(t.db, { userId: up.id, txHash: keccak256(toUtf8Bytes(`d${n}`)), logIndex: 0, blockNumber: 1, from: Wallet.createRandom().address, amount: toUnits('30') });
  const [dep] = (await notes(up.id)).filter((x) => x.kind === 'deposit');
  assert.equal(dep.title, '30 USDT deposit received');
  assert.ok((await outbox(up.email)).some((e) => /30 USDT deposit received/.test(e.subject)), 'deposits are always emailed');
});

test('the member API: list, unread count, mark one or all read, email preference; only your own notices', async () => {
  const sponsor = await mk({ username: 'apisponsor', email: 'apisponsor@x.com' });
  const { cookie } = await login(t, 'apisponsor@x.com');
  await login(t, 'one@x.com', 'apisponsor');
  await login(t, 'two@x.com', 'apisponsor');

  let me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.unreadNotifications, 2);
  assert.equal(me.emailNotifications, true);
  const list = (await t.app.inject({ method: 'GET', url: '/api/me/notifications', headers: { cookie } })).json();
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].read, false);

  const other = await mk();
  const [[foreign]] = await t.db.query("INSERT INTO notifications (user_id, kind, title, body) VALUES (?, 'announcement', 'x', 'y') RETURNING id", [other.id]);
  let r = (await t.app.inject({ method: 'POST', url: '/api/me/notifications/read', headers: { cookie }, payload: { ids: [list.items[0].id, foreign.id] } })).json();
  assert.equal(r.unread, 1);
  assert.equal((await notes(other.id))[0].read_at, null, 'someone else\'s notice is untouched');
  r = (await t.app.inject({ method: 'POST', url: '/api/me/notifications/read', headers: { cookie }, payload: {} })).json();
  assert.equal(r.unread, 0);

  r = (await t.app.inject({ method: 'PUT', url: '/api/me/notifications/email', headers: { cookie }, payload: { on: false } })).json();
  assert.equal(r.emailNotifications, false);
  me = (await t.app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
  assert.equal(me.emailNotifications, false);
  assert.equal(sponsor.id > 0, true);
  assert.equal((await t.app.inject({ method: 'GET', url: '/api/me/notifications' })).statusCode, 401);
});

test('announcements: preview, to everyone / active members / one member, email only to those who want it', async () => {
  await mk({ email: 'staffer@x.com', username: 'staffer' });
  const plain = await staffLogin(t, 'staffer@x.com', { role: 'admin', permissions: ['members.view'] });
  const denied = await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie: plain.cookie }, payload: { audience: 'all', title: 'x', body: 'y' } });
  assert.equal(denied.statusCode, 403);

  await t.db.query("UPDATE users SET role = 'user' WHERE email = 'staffer@x.com'");
  await mk({ email: 'boss2@x.com', username: 'boss2' });
  const { cookie } = await staffLogin(t, 'boss2@x.com', { role: 'admin', permissions: ['notifications.send'] });
  const [[{ members }]] = await t.db.query("SELECT COUNT(*) AS members FROM users WHERE role = 'user' AND suspended_at IS NULL");
  const [[{ active }]] = await t.db.query("SELECT COUNT(*) AS active FROM users WHERE role = 'user' AND suspended_at IS NULL AND membership_expires_at > UTC_TIMESTAMP()");
  const [[{ wantEmail }]] = await t.db.query("SELECT COUNT(*) AS wantEmail FROM users WHERE role = 'user' AND suspended_at IS NULL AND email_notifications = 1");

  const p = (await t.app.inject({ method: 'POST', url: '/api/admin/notifications/preview', headers: { cookie }, payload: { audience: 'all', email: true } })).json();
  assert.equal(p.recipients, Number(members));
  assert.equal(p.emails, Number(wantEmail));

  const bad = await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie }, payload: { audience: 'all', title: 'Hi', body: 'x', link: 'javascript:alert(1)' } });
  assert.equal(bad.statusCode, 400);

  const all = (await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie }, payload: { audience: 'all', title: 'Maintenance tonight', body: 'Back at 2am.', link: '/', email: true } })).json();
  assert.equal(all.recipients, Number(members));
  assert.equal(all.emails, Number(wantEmail));
  const act = (await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie }, payload: { audience: 'active', title: 'Thank you', body: 'For being a member.' } })).json();
  assert.equal(act.recipients, Number(active));
  assert.equal(act.emails, 0);

  const off = await mk({ email: 'quiet@x.com', username: 'quiet' });
  await t.db.query('UPDATE users SET email_notifications = 0 WHERE id = ?', [off.id]);
  const one = (await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie }, payload: { audience: 'member', member: '@quiet', title: 'About your account', body: 'Please reply.', email: true } })).json();
  assert.deepEqual([one.recipients, one.emails], [1, 1], 'a message to one member is emailed even with announcements off');
  const missing = await t.app.inject({ method: 'POST', url: '/api/admin/notifications', headers: { cookie }, payload: { audience: 'member', member: 'nobody_here', title: 'x', body: 'y' } });
  assert.equal(missing.statusCode, 400);

  const hist = (await t.app.inject({ method: 'GET', url: '/api/admin/notifications', headers: { cookie } })).json();
  assert.equal(hist.broadcasts[0].title, 'About your account');
  assert.ok(hist.emailsWaiting >= Number(wantEmail));
});

test('the outbox sends HTML emails with the logo and a link to the screen, retries, and gives up after three tries', async () => {
  await t.db.query("UPDATE email_outbox SET status = 'sent' WHERE status = 'pending'");
  const u = await mk({ email: 'inbox@x.com' });
  await t.db.query(
    "INSERT INTO email_outbox (user_id, to_email, subject, payload) VALUES (?, 'inbox@x.com', 'ALLI APP: Hello', ?)",
    [u.id, JSON.stringify({ title: 'Hello', body: 'First line.\n\nSecond <b>paragraph</b>.', link: '/referrals/run', optional: true })],
  );
  t.sent.length = 0;
  assert.equal(await sendOutbox(t.ctx), 1);
  const m = t.sent[0];
  assert.equal(m.to, 'inbox@x.com');
  assert.match(m.html, /\/img\/email-logo\.png/);
  assert.match(m.html, new RegExp(`${t.cfg.publicUrl.replace(/\/$/, '')}/referrals/run`));
  assert.match(m.html, /Second &lt;b&gt;paragraph&lt;\/b&gt;\./, 'the message is escaped, never HTML');
  assert.match(m.text, /turn these emails off/);
  assert.equal(await sendOutbox(t.ctx), 0, 'sent once');

  await t.db.query(
    "INSERT INTO email_outbox (user_id, to_email, subject, payload) VALUES (?, 'bounce@x.com', 'ALLI APP: x', ?)",
    [u.id, JSON.stringify({ title: 'x', body: 'y' })],
  );
  const real = t.ctx.mailer;
  t.ctx.mailer = { async send() { throw new Error('SMTP down'); } };
  for (let i = 0; i < 3; i++) await sendOutbox(t.ctx);
  t.ctx.mailer = real;
  const [[row]] = await t.db.query("SELECT status, attempts, error FROM email_outbox WHERE to_email = 'bounce@x.com'");
  assert.deepEqual([row.status, row.attempts, row.error], ['failed', 3, 'SMTP down']);
});

test('membership reminders: three days before it ends, once per membership period', async () => {
  const u = await mk({ activeDays: 2 });
  await remindExpiring(t.db);
  await remindExpiring(t.db);
  let r = (await notes(u.id)).filter((x) => x.kind === 'membership_expiring');
  assert.equal(r.length, 1);
  assert.match(r[0].body, /Renew it to keep/);
  // Renewed for another period, then near its end again: a new reminder.
  await t.db.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() + INTERVAL 33 DAY WHERE id = ?', [u.id]);
  await remindExpiring(t.db);
  await t.db.query('UPDATE users SET membership_expires_at = UTC_TIMESTAMP() + INTERVAL 1 DAY, expiry_reminded_at = UTC_TIMESTAMP() - INTERVAL 30 DAY WHERE id = ?', [u.id]);
  await remindExpiring(t.db);
  r = (await notes(u.id)).filter((x) => x.kind === 'membership_expiring');
  assert.equal(r.length, 2);
});

test('email templates: the sign-in code is in the subject, the text and big in the HTML', () => {
  const m = codeEmail({ publicUrl: 'https://alliapp.io', code: '123456', minutes: 10 });
  assert.equal(m.subject, 'Your ALLI APP code: 123456');
  assert.match(m.text, /123456/);
  assert.match(m.html, /font-size:34px[^>]*>123456</);
  assert.match(m.html, /https:\/\/alliapp\.io\/img\/email-logo\.png/);
  const notice = noticeEmail({ publicUrl: 'https://alliapp.io/', title: 'Hi', body: 'x', link: 'https://example.com/a' });
  assert.match(notice.html, /href="https:\/\/example\.com\/a"/);
});

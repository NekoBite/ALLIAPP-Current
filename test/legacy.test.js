import { test, before, after } from 'node:test';
import { sendOutbox } from '../src/services/notify.js';
import assert from 'node:assert/strict';
import { setup, makeUser, login, balance, staffLogin } from './helpers.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { googleSignIn } from '../src/services/auth.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const req = (method, url, cookie, payload) => t.app.inject({ method, url, headers: cookie ? { cookie } : {}, payload });
async function patch(p) {
  const { config } = await currentSettings(t.db);
  await saveSettings(t.db, { actorId: null, config: { ...config, ...p } });
}
const one = async (sql, args) => (await t.db.query(sql, args))[0][0];
const userByEmail = (email) => one('SELECT * FROM users WHERE email = ?', [email]);
async function admin(email, permissions, role = 'admin') {
  await makeUser(t, { email, username: email.split('@')[0].replace(/[^A-Za-z0-9_]/g, '_') });
  return (await staffLogin(t, email, { role, permissions })).cookie;
}

/** A small archive in the shape console-archive.js downloads. Every email is invented. */
function archive(members, commissions = []) {
  return {
    format: 'aura-archive', version: 1, source: 'https://old.example', capturedAt: '2026-11-20T03:00:00.000Z',
    counts: { members: members.length }, checks: { noProfile: [], sponsorNotInSponsorsReferralList: [], problems: [] },
    members: members.map((m) => ({
      id: m.id ?? null, email: m.email, tier: m.tier ?? 'LEATHER', status: 'ACTIVE', verified: m.verified ?? true,
      registered: '2026-06-11T13:54:27', alli: m.alli ?? 0, usdt: m.usdt ?? 0, sponsorEmail: m.sponsor ?? null,
      wallet: m.wallet ?? null, referralEarned: m.earned ?? 0, commissionCount: 0, questsDone: 3, starsEarned: 5,
      directReferrals: (m.kids ?? []).map((e, i) => ({ genLabel: `Gen ${i + 1}`, email: e, tier: 'SILVER', commission: 'paid' })),
      commissionsEarned: [], withdrawals: [], upgrades: [], transactions: [], truncated: null, inList: true, profileRead: m.profileRead ?? true, profileWarnings: [],
    })),
    commissions,
    raw: {},
  };
}
const importAs = (cookie, a, fileName = 'aura-archive-2026-11-20.json') => req('POST', '/api/admin/legacy/import', cookie, { archive: a, fileName });

let superCookie;
let legacyCookie;
let khomsan;

test('setup: staff, and the default sponsor (Khomsan) who exists as a member', async () => {
  superCookie = await admin('owner@x.com', null, 'superadmin');
  legacyCookie = await admin('helper@x.com', ['members.view', 'members.legacy']);
  khomsan = await makeUser(t, { email: 'khomsan@x.com', username: 'khomsan' });
});

test('default sponsor: must be an existing username; sign-ups without an invite link go under it, invites still win', async () => {
  const bad = await req('PUT', '/api/admin/settings', superCookie, { config: { defaultSponsor: 'nobody_here' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /No member has the username/);
  const ok = await req('PUT', '/api/admin/settings', superCookie, { config: { defaultSponsor: 'khomsan' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await currentSettings(t.db)).config.defaultSponsor, 'khomsan');

  await login(t, 'walkin@x.com');
  let u = await userByEmail('walkin@x.com');
  assert.equal(Number(u.sponsor_id), khomsan);
  assert.equal(u.sponsor_source, 'default');

  const inviter = await makeUser(t, { email: 'inviter@x.com', username: 'inviter' });
  await login(t, 'invited@x.com', 'inviter');
  u = await userByEmail('invited@x.com');
  assert.equal(Number(u.sponsor_id), inviter);
  assert.equal(u.sponsor_source, 'invite');

  // A link to a username that does not exist is the same as no link.
  await login(t, 'typo@x.com', 'not_a_user');
  assert.equal(Number((await userByEmail('typo@x.com')).sponsor_id), khomsan);

  // Google sign-up too.
  await googleSignIn(t.ctx, { sub: 'g-123', email: 'gwalkin@x.com' }, null);
  assert.equal(Number((await userByEmail('gwalkin@x.com')).sponsor_id), khomsan);

  // Invite-only sign-up still refuses a sign-up without a link.
  await patch({ referralRequired: true });
  await req('POST', '/api/auth/request-code', null, { email: 'blocked@x.com' });
  const code = t.sent.filter((m) => m.to === 'blocked@x.com').at(-1).subject.match(/(\d{6})/)[1];
  const r = await req('POST', '/api/auth/verify', null, { email: 'blocked@x.com', code });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /invitation only/);
  await patch({ referralRequired: false });
});

test('members with no sponsor are placed under the default sponsor: superadmin only, staff and the sponsor skipped, recorded', async () => {
  const a = await makeUser(t, { email: 'orphan1@x.com' });
  const b = await makeUser(t, { email: 'orphan2@x.com' });
  const overview = (await req('GET', '/api/admin/sponsor', superCookie)).json();
  assert.equal(overview.defaultSponsor, 'khomsan');
  assert.ok(overview.unsponsored >= 2);

  assert.equal((await req('POST', '/api/admin/sponsor/place-unsponsored', legacyCookie, {})).statusCode, 403);
  const dry = (await req('POST', '/api/admin/sponsor/place-unsponsored', superCookie, { dryRun: true })).json();
  assert.equal(dry.moved, 0);
  assert.equal(Number((await userByEmail('orphan1@x.com')).sponsor_id || 0), 0, 'a dry run moves nobody');

  const res = (await req('POST', '/api/admin/sponsor/place-unsponsored', superCookie, {})).json();
  assert.equal(res.moved, dry.count);
  for (const id of [a, b]) {
    const u = await one('SELECT sponsor_id, sponsor_source FROM users WHERE id = ?', [id]);
    assert.equal(Number(u.sponsor_id), khomsan);
    assert.equal(u.sponsor_source, 'default');
    assert.equal((await one('SELECT COUNT(*) AS n FROM sponsor_changes WHERE user_id = ?', [id])).n, 1);
  }
  assert.equal((await userByEmail('khomsan@x.com')).sponsor_id, null, 'the default sponsor is not placed under themselves');
  assert.equal((await userByEmail('owner@x.com')).sponsor_id, null, 'staff stay outside the tree');
  assert.equal((await req('GET', '/api/admin/sponsor', superCookie)).json().unsponsored, 0);
  assert.ok(await one("SELECT id FROM audit_log WHERE action = 'members.place_under_default_sponsor'"));
});

test('importing the archive: only an aura-archive file; needs members.legacy; a second import updates and keeps rows once', async () => {
  assert.equal((await importAs(superCookie, { hello: 1 })).statusCode, 400);
  const noPerm = await admin('plain@x.com', ['members.view']);
  assert.equal((await importAs(noPerm, archive([{ email: 'x@y.z' }]))).statusCode, 403);
  // A file from the older console script in a month-first browser: day and month swapped. Refused, nothing stored.
  const swapped = await importAs(legacyCookie, archive([{ email: 'swapped@aura.test', tier: 'GOLD', alli: 1, usdt: 0 }],
    [{ at: '2026-21-11T06:33:46', atRaw: '11/21/2026, 6:33:46 PM', beneficiary: 'swapped@aura.test', source: 'oldrunner@aura.test', generation: 1, percent: 20, amount: 5, status: 'CREDITED' }]));
  assert.equal(swapped.statusCode, 400, swapped.body);
  assert.match(swapped.body, /impossible/);
  assert.equal(await one("SELECT * FROM legacy_members WHERE email = 'swapped@aura.test'"), undefined);

  const commissions = [
    { at: '2026-11-13T12:32:24', atRaw: '13/11/2026, 12:32:24', beneficiary: 'oldboss@aura.test', source: 'oldrunner@aura.test', generation: 1, percent: 20, amount: 5, status: 'CREDITED' },
  ];
  const first = await importAs(legacyCookie, archive([
    { email: 'OldBoss@aura.test', tier: 'GOLD', alli: 52639776, usdt: 2.5, kids: ['oldrunner@aura.test', 'oldkid2@aura.test'] },
    { email: 'oldrunner@aura.test', tier: 'SILVER', alli: 290000, usdt: 12.25, sponsor: 'oldboss@aura.test', verified: true },
    { email: 'oldkid2@aura.test', tier: 'LEATHER', alli: 0, usdt: 0, sponsor: 'oldboss@aura.test' },
    { email: 'fake.unverified@nowhere.test', tier: 'SILVER', alli: 1000, usdt: 0, verified: false },
    { email: 'nomail_ever@fake.test', tier: 'GOLD', alli: 50844015.8044, usdt: 7.5, sponsor: 'oldboss@aura.test', wallet: '0x838cAAeA080ADb6a4407c776F3F4C33AAC1A3F85' },
    { email: 'not an email' },
  ], commissions));
  assert.equal(first.statusCode, 200, first.body);
  const c1 = first.json();
  assert.equal(c1.members, 5);
  assert.equal(c1.added, 5);
  assert.equal(c1.skipped, 1);
  assert.equal(c1.commissionsAdded, 1);
  const boss = await one("SELECT * FROM legacy_members WHERE email = 'oldboss@aura.test'");
  assert.equal(boss.alli_balance, '52639776.000000000000000000');
  assert.equal((await one("SELECT alli_balance FROM legacy_members WHERE email = 'nomail_ever@fake.test'")).alli_balance, '50844015.804400000000000000');

  const second = (await importAs(legacyCookie, archive([{ email: 'oldboss@aura.test', tier: 'GOLD', alli: 52639777, usdt: 2.5 }], commissions))).json();
  assert.equal(second.updated, 1);
  assert.equal(second.commissionsAdded, 0);
  assert.equal((await one("SELECT alli_balance FROM legacy_members WHERE email = 'oldboss@aura.test'")).alli_balance, '52639777.000000000000000000');

  const overview = (await req('GET', '/api/admin/legacy', legacyCookie)).json();
  assert.equal(overview.archive.members, 5);
  assert.equal(overview.archive.commissions, 1);
  const search = (await req('GET', '/api/admin/legacy/archive?q=0x838c', legacyCookie)).json();
  assert.equal(search.rows[0].email, 'nomail_ever@fake.test');
  const detail = (await req('GET', `/api/admin/legacy/archive/${boss.id}`, legacyCookie)).json();
  assert.equal(detail.commissionsEarned.length, 1);
  assert.equal(detail.team.length, 3);
});

test('same email: the member sees their old account at sign-up and moves it over themselves', async () => {
  // oldrunner's old sponsor (oldboss) has no ALLI account yet; they sign up without an invite → under Khomsan.
  const { cookie } = await login(t, 'oldrunner@aura.test');
  const me = (await req('GET', '/api/me', cookie)).json();
  assert.equal(me.legacyPrompt, true);
  let status = (await req('GET', '/api/me/legacy', cookie)).json();
  assert.equal(status.match.email, 'oldrunner@aura.test');
  assert.equal(status.match.alli, '290000');
  assert.equal(status.match.movesNow, true);
  assert.equal(status.claimed, null);

  const claim = await req('POST', '/api/me/legacy/claim', cookie);
  assert.equal(claim.statusCode, 200, claim.body);
  status = claim.json();
  assert.equal(status.match, null);
  assert.equal(status.claimed.alli, '290000', 'the old balance is shown as a record');
  assert.equal(status.request.status, 'approved');
  assert.equal(status.prompt, false);
  assert.doesNotMatch(status.request.messages.at(-1).body, /Added/);
  assert.match(status.request.messages.at(-1).body, /old AURA RUN balances and wallet do not move/, 'members are told balances and the old wallet stay behind');

  // Old balances never move: no ALLI, no USDT, no ledger or ALLI entry.
  const u = await userByEmail('oldrunner@aura.test');
  assert.equal(u.alli_balance, '0.000000000000000000');
  assert.equal(u.shoe_tier, 'silver');
  assert.equal(u.legacy, 1);
  assert.equal(Number(await balance(t, u.id) ?? 0), 0);
  assert.equal((await one("SELECT COUNT(*) AS n FROM ledger_entries WHERE user_id = ? AND kind = 'legacy_import'", [u.id])).n, 0);
  assert.equal((await one("SELECT COUNT(*) AS n FROM alli_entries WHERE user_id = ? AND kind = 'legacy_import'", [u.id])).n, 0);
  assert.equal(Number(u.sponsor_id), khomsan, 'old sponsor not here yet, so they stay under the default sponsor');
  await sendOutbox(t.ctx); // notices are emailed from the outbox
  assert.ok(t.sent.some((m) => m.to === 'oldrunner@aura.test' && /AURA RUN progress/.test(m.subject)));
  assert.equal((await req('GET', '/api/me', cookie)).json().legacyPrompt, false);

  // Twice is refused: nothing left to claim.
  assert.equal((await req('POST', '/api/me/legacy/claim', cookie)).statusCode, 404);
});

test('an old account the old panel did not mark Verified moves at once too, unless that setting is off; then staff approve it in one click', async () => {
  // Off: it waits for staff.
  await patch({ legacyAutoClaimUnverified: false });
  const { cookie } = await login(t, 'fake.unverified@nowhere.test');
  assert.equal((await req('GET', '/api/me/legacy', cookie)).json().match.movesNow, false);
  const status = (await req('POST', '/api/me/legacy/claim', cookie)).json();
  assert.equal(status.request.status, 'open');
  assert.equal(status.claimed, null);
  const list = (await req('GET', '/api/admin/legacy/requests', legacyCookie)).json();
  const row = list.rows.find((r) => r.email === 'fake.unverified@nowhere.test' && r.kind === 'email_match');
  assert.equal(row.match.confidence, 'certain');
  assert.equal(row.match.reason, 'same email as the old account');
  assert.match(row.match.summary, /Silver shoe/);
  // One click, no note to type: it moves with everything on, and the note says who and why.
  const ok = await req('POST', `/api/admin/legacy/requests/${row.id}/approve`, legacyCookie, { legacyId: row.match.legacyId });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await userByEmail('fake.unverified@nowhere.test')).shoe_tier, 'silver');
  const r = await one('SELECT status, decision_note FROM legacy_requests WHERE id = ?', [row.id]);
  assert.equal(r.status, 'approved');
  assert.match(r.decision_note, /^Approved by helper@x\.com: same email/);
  assert.equal((await req('POST', `/api/admin/legacy/requests/${row.id}/approve`, legacyCookie, {})).statusCode, 409, 'closed');

  // On (the default): an unverified same-email account moves at once.
  await patch({ legacyAutoClaimUnverified: true });
  await importAs(legacyCookie, archive([{ email: 'unverified.ok@aura.test', tier: 'SILVER', alli: 1, verified: false }]));
  const me = await login(t, 'unverified.ok@aura.test');
  assert.equal((await req('GET', '/api/me/legacy', me.cookie)).json().match.movesNow, true);
  const moved = (await req('POST', '/api/me/legacy/claim', me.cookie)).json();
  assert.equal(moved.claimed.email, 'unverified.ok@aura.test');
});

test('a member who used a non-existent email asks staff; staff ask for more, the member answers, staff move it with a note', async () => {
  // The old sponsor signs up first (same email) and moves their own: their old team members already here come back.
  const boss = await login(t, 'oldboss@aura.test');
  const bossStatus = (await req('POST', '/api/me/legacy/claim', boss.cookie)).json();
  assert.equal(bossStatus.claimed.email, 'oldboss@aura.test');
  const bossUser = await userByEmail('oldboss@aura.test');
  assert.equal(bossUser.shoe_tier, 'gold');
  assert.equal(Number((await userByEmail('oldrunner@aura.test')).sponsor_id), bossUser.id, 'oldrunner came back under their old sponsor');
  assert.equal((await one("SELECT source FROM sponsor_changes WHERE user_id = ? ORDER BY id DESC LIMIT 1", [(await userByEmail('oldrunner@aura.test')).id])).source, 'legacy');

  // The member who had a fake email signs up with a real one, without an invite (under Khomsan).
  const { cookie } = await login(t, 'real.person@gmail.test');
  const user = await userByEmail('real.person@gmail.test');
  assert.equal((await req('GET', '/api/me/legacy', cookie)).json().match, null);

  let r = await req('POST', '/api/me/legacy/requests', cookie, { oldEmail: 'nomail_ever@fake.test' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /phone number or LINE/);
  r = await req('POST', '/api/me/legacy/requests', cookie, { oldWallet: '0x1234', contact: 'line: realp' });
  assert.equal(r.statusCode, 400);
  r = await req('POST', '/api/me/legacy/requests', cookie, {
    oldEmail: 'NoMail_Ever@fake.test', oldSponsor: 'oldboss@aura.test', contact: '+66 81 234 5678', details: 'Gold, about 50 million ALLI',
  });
  assert.equal(r.statusCode, 200, r.body);
  const requestId = r.json().request.id;
  assert.equal(r.json().request.status, 'open');
  assert.equal((await req('POST', '/api/me/legacy/requests', cookie, { oldEmail: 'a@b.c', contact: 'x' })).statusCode, 409);

  // Staff see it, with the old account as a candidate.
  let detail = (await req('GET', `/api/admin/legacy/requests/${requestId}`, legacyCookie)).json();
  assert.equal(detail.member.email, 'real.person@gmail.test');
  const cand = detail.candidates.find((c) => c.email === 'nomail_ever@fake.test');
  assert.ok(cand, 'the archive record is offered');

  // Staff ask for KYC information: the member is emailed at their new, real address.
  const ask = await req('POST', `/api/admin/legacy/requests/${requestId}/messages`, legacyCookie, { body: 'Please send a photo of your ID card on LINE @alli and the date you joined.' });
  assert.equal(ask.statusCode, 200, ask.body);
  await sendOutbox(t.ctx); // notices are emailed from the outbox
  assert.ok(t.sent.some((m) => m.to === 'real.person@gmail.test' && /photo of your ID card/.test(m.text)));
  let mine = (await req('GET', '/api/me/legacy', cookie)).json();
  assert.equal(mine.request.status, 'needs_info');
  assert.equal(mine.request.unread, true);
  assert.equal(mine.request.messages.at(-1).author, 'staff');
  assert.equal(mine.request.messages.at(-1).staff, undefined, 'members never see which staff member wrote');

  const reply = await req('POST', `/api/me/legacy/requests/${requestId}/messages`, cookie, { body: 'Sent on LINE. I joined in June.' });
  assert.equal(reply.json().request.status, 'open');
  detail = (await req('GET', `/api/admin/legacy/requests/${requestId}`, legacyCookie)).json();
  assert.equal(detail.messages.at(-1).body, 'Sent on LINE. I joined in June.');

  // Preview, then move. The note (how staff confirmed it) is required.
  const preview = (await req('POST', '/api/admin/legacy/preview', legacyCookie, { userId: user.id, legacyId: cand.id })).json();
  assert.equal(preview.blocked, null);
  assert.equal(preview.plan.alli, undefined, 'balances are not part of a move');
  assert.equal(preview.plan.profileRead, true);
  assert.equal(preview.plan.sponsor.username, bossUser.username);
  const apply = await req('POST', '/api/admin/legacy/apply', legacyCookie, {
    userId: user.id, legacyId: cand.id, requestId, note: 'ID card matched on LINE; join date and sponsor match', options: { downline: true, balances: true },
  });
  assert.equal(apply.statusCode, 200, apply.body);
  const after = await userByEmail('real.person@gmail.test');
  assert.equal(after.alli_balance, '0.000000000000000000', 'an old "balances" option is ignored: balances never move');
  assert.equal(after.shoe_tier, 'gold');
  assert.equal(Number(after.sponsor_id), bossUser.id, 'back under the old sponsor, out of the default sponsor');
  assert.equal(Number(await balance(t, user.id) ?? 0), 0);
  mine = (await req('GET', '/api/me/legacy', cookie)).json();
  assert.equal(mine.claimed.email, 'nomail_ever@fake.test');
  assert.equal(mine.request.status, 'approved');

  // The same old account cannot go to anyone else, and the member cannot get a second one.
  const other = await makeUser(t, { email: 'someone.else@x.com' });
  const again = await req('POST', '/api/admin/legacy/apply', legacyCookie, { userId: other, legacyId: cand.id, note: 'x' });
  assert.equal(again.statusCode, 409);
  const kid2 = await one("SELECT id FROM legacy_members WHERE email = 'oldkid2@aura.test'");
  const second = await req('POST', '/api/admin/legacy/apply', legacyCookie, { userId: user.id, legacyId: kid2.id, note: 'x' });
  assert.equal(second.statusCode, 409);
  assert.ok(await one("SELECT id FROM audit_log WHERE action = 'legacy.apply' AND JSON_VALUE(details, '$.requestId') = ?", [requestId]));
});

test('a sponsor chosen with an invite link is never replaced by the old one; the tree never loops', async () => {
  await importAs(legacyCookie, archive([
    { email: 'loop.top@aura.test', alli: 1, sponsor: 'loop.bottom@aura.test' },
    { email: 'loop.bottom@aura.test', alli: 1, sponsor: 'someone.unknown@aura.test' },
    { email: 'invited.old@aura.test', alli: 1, sponsor: 'oldboss@aura.test' },
  ]));
  // invited.old joined with an invite link from inviter: their sponsor stays.
  await login(t, 'invited.old@aura.test', 'inviter');
  const inv = await login(t, 'invited.old@aura.test');
  await req('POST', '/api/me/legacy/claim', inv.cookie);
  assert.equal(Number((await userByEmail('invited.old@aura.test')).sponsor_id), (await userByEmail('inviter@x.com')).id);

  // loop.bottom is under loop.top in the new tree; loop.top's OLD sponsor is loop.bottom. Moving loop.top under
  // loop.bottom would make a loop, so it is skipped.
  const top = await makeUser(t, { email: 'loop.top@aura.test' });
  const bottom = await makeUser(t, { email: 'loop.bottom@aura.test', sponsorId: top });
  await t.db.query("UPDATE users SET sponsor_source = 'default' WHERE id = ?", [bottom]);
  const legacyTop = await one("SELECT id FROM legacy_members WHERE email = 'loop.top@aura.test'");
  const r = await req('POST', '/api/admin/legacy/apply', legacyCookie, { userId: top, legacyId: legacyTop.id, note: 'test' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await one('SELECT sponsor_id FROM users WHERE id = ?', [top])).sponsor_id, null);
  assert.ok(r.json().applied.notes.some((n) => /loop/.test(n)));
});

test('two staff moving the same old account at once: exactly one wins', async () => {
  await importAs(legacyCookie, archive([{ email: 'race@aura.test', alli: 1000, usdt: 3 }]));
  const legacy = await one("SELECT id FROM legacy_members WHERE email = 'race@aura.test'");
  const ids = [];
  for (let i = 0; i < 6; i += 1) ids.push(await makeUser(t, { email: `racer${i}@x.com` }));
  const results = await Promise.all(ids.map((userId) => req('POST', '/api/admin/legacy/apply', legacyCookie, { userId, legacyId: legacy.id, note: 'race' })));
  assert.equal(results.filter((x) => x.statusCode === 200).length, 1);
  assert.equal(results.filter((x) => x.statusCode === 409).length, 5);
  const [[{ n }]] = await t.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'legacy.apply' AND JSON_VALUE(details, '$.legacyId') = ?", [legacy.id]);
  assert.equal(n, 1);
});

test('an old account whose profile page the archive lacks: staff move it, no self-move, and the next import fills in its sponsor', async () => {
  await importAs(legacyCookie, archive([
    { email: 'listonly@aura.test', tier: 'GOLD', alli: 20122764, usdt: 7424.51, profileRead: false },
    { email: 'listonly.self@aura.test', tier: 'SILVER', alli: 5, profileRead: false },
  ]));
  const l = await one("SELECT id FROM legacy_members WHERE email = 'listonly@aura.test'");
  const userId = await makeUser(t, { email: 'listonly.new@x.com' });
  const preview = (await req('POST', '/api/admin/legacy/preview', legacyCookie, { userId, legacyId: l.id })).json();
  assert.equal(preview.plan.profileRead, false);
  assert.match(preview.plan.sponsorNote, /Not known/);
  // No "move anyway" and no note needed: the shoe moves now.
  const ok = await req('POST', '/api/admin/legacy/apply', legacyCookie, { userId, legacyId: l.id });
  assert.equal(ok.statusCode, 200, ok.body);
  const u = await one('SELECT alli_balance, shoe_tier FROM users WHERE id = ?', [userId]);
  assert.equal(u.alli_balance, '0.000000000000000000');
  assert.equal(u.shoe_tier, 'gold');

  // The member's own same-email move waits for staff instead of moving at once.
  const { cookie } = await login(t, 'listonly.self@aura.test');
  let status = (await req('GET', '/api/me/legacy', cookie)).json();
  assert.equal(status.match.movesNow, false);
  status = (await req('POST', '/api/me/legacy/claim', cookie)).json();
  assert.equal(status.claimed, null);
  assert.equal(status.request.status, 'open');

  // A newer archive has the moved account's profile page: its sponsor is filled in (figures stay), and the member
  // shows up in "Old sponsors to fix".
  await makeUser(t, { email: 'listonly.boss@aura.test', username: 'listboss' });
  const again = await importAs(legacyCookie, archive([
    { email: 'listonly@aura.test', tier: 'LEATHER', alli: 1, sponsor: 'listonly.boss@aura.test' },
  ]));
  assert.equal(again.json().profilesFilled, 1);
  const filled = await one("SELECT sponsor_email, alli_balance FROM legacy_members WHERE email = 'listonly@aura.test'");
  assert.equal(filled.sponsor_email, 'listonly.boss@aura.test');
  assert.equal(Number(filled.alli_balance), 20122764, 'a moved account keeps the figures it was moved with');
  const repairs = (await req('GET', '/api/admin/legacy/sponsor-repairs', legacyCookie)).json();
  assert.ok(repairs.fix.some((x) => Number(x.userId) === Number(userId) && x.oldSponsor.username === 'listboss'));
});

test('one button per request: certain moves in one click, likely needs a check, no match asks for details, and all certain at once', async () => {
  await importAs(legacyCookie, archive([
    { email: 'typed.wallet@aura.test', tier: 'SILVER', alli: 1, wallet: '0xAbCdEf0000000000000000000000000000000001' },
    { email: 'typed.only@aura.test', tier: 'GOLD', alli: 1 },
    { email: 'bulk.one@aura.test', tier: 'SILVER', alli: 1, sponsor: 'someone@aura.test' },
  ]));
  const ask = async (email, body) => {
    const { cookie } = await login(t, email);
    const r = await req('POST', '/api/me/legacy/requests', cookie, { contact: 'LINE @me', ...body });
    assert.equal(r.statusCode, 200, r.body);
    return (await one('SELECT id FROM legacy_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1', [(await userByEmail(email)).id])).id;
  };
  const certainId = await ask('new.wallet@x.com', { oldEmail: 'Typed.Wallet@aura.test', oldWallet: '0xabcdef0000000000000000000000000000000001' });
  const likelyId = await ask('new.only@x.com', { oldEmail: 'typed.only@aura.test' });
  const noneId = await ask('new.none@x.com', { oldEmail: 'nobody@aura.test', contact: 'LINE @x' });
  const bulkId = await ask('new.bulk@x.com', { oldEmail: 'bulk.one@aura.test', oldSponsor: 'someone@aura.test' });

  const rows = (await req('GET', '/api/admin/legacy/requests', legacyCookie)).json().rows;
  const by = (id) => rows.find((r) => r.id === id);
  assert.equal(by(certainId).match.confidence, 'certain');
  assert.equal(by(certainId).match.reason, 'old email and old wallet match');
  assert.equal(by(likelyId).match.confidence, 'likely');
  assert.equal(by(noneId).match, null);
  assert.equal(by(bulkId).match.reason, 'old email and old sponsor match');

  // A stale screen (the match changed) is refused; the shown match moves.
  assert.equal((await req('POST', `/api/admin/legacy/requests/${likelyId}/approve`, legacyCookie, { legacyId: 999999 })).statusCode, 409);
  const likely = await req('POST', `/api/admin/legacy/requests/${likelyId}/approve`, legacyCookie, { legacyId: by(likelyId).match.legacyId });
  assert.equal(likely.statusCode, 200, likely.body);
  assert.equal((await userByEmail('new.only@x.com')).shoe_tier, 'gold');

  // No match: approving is refused; "Ask for details" sends the ready-made message and waits for the member.
  assert.equal((await req('POST', `/api/admin/legacy/requests/${noneId}/approve`, legacyCookie, {})).statusCode, 409);
  const asked = await req('POST', `/api/admin/legacy/requests/${noneId}/ask-details`, legacyCookie, {});
  assert.equal(asked.statusCode, 200, asked.body);
  assert.equal((await one('SELECT status FROM legacy_requests WHERE id = ?', [noneId])).status, 'needs_info');
  assert.match((await one("SELECT body FROM legacy_request_messages WHERE request_id = ? AND author = 'staff' ORDER BY id DESC LIMIT 1", [noneId])).body, /old wallet address/);

  // All certain matches at once (the preview first moves nobody).
  const pre = (await req('POST', '/api/admin/legacy/requests/approve-certain', legacyCookie, { dryRun: true })).json();
  assert.ok(pre.count >= 2);
  assert.equal((await one('SELECT claimed_user_id FROM legacy_members WHERE email = ?', ['bulk.one@aura.test'])).claimed_user_id, null);
  const all = (await req('POST', '/api/admin/legacy/requests/approve-certain', legacyCookie, {})).json();
  assert.equal(all.moved, pre.count);
  assert.deepEqual(all.failed, []);
  for (const [id, email] of [[certainId, 'new.wallet@x.com'], [bulkId, 'new.bulk@x.com']]) {
    assert.equal((await one('SELECT status FROM legacy_requests WHERE id = ?', [id])).status, 'approved');
    assert.equal((await userByEmail(email)).shoe_tier, 'silver');
  }
  assert.equal((await req('POST', '/api/admin/legacy/requests/approve-certain', legacyCookie, { dryRun: true })).json().count, 0);
});

test('the downline shows the old AURA RUN team not here yet, with a status, once the old account was moved', async () => {
  await importAs(legacyCookie, archive([
    { email: 'team.boss@aura.test', tier: 'GOLD', kids: ['team.a@aura.test', 'team.b@aura.test', 'team.c@aura.test', 'team.d@aura.test', 'team.e@aura.test'] },
    { email: 'team.a@aura.test', sponsor: 'team.boss@aura.test', kids: ['team.a1@aura.test'] },
    { email: 'team.a1@aura.test', sponsor: 'team.a@aura.test' },
    { email: 'team.b@aura.test', sponsor: 'team.boss@aura.test' },
    { email: 'team.c@aura.test', sponsor: 'team.boss@aura.test' },
    { email: 'team.d@aura.test', sponsor: 'team.boss@aura.test' },
    { email: 'team.d1@aura.test', sponsor: 'team.d@aura.test' },
    // team.e is only in the boss's own referral list.
  ]));
  const boss = await login(t, 'team.boss@aura.test');
  const downline = async () => (await req('GET', '/api/me/downline', boss.cookie)).json();
  assert.deepEqual((await downline()).oldTeam, [], 'nothing before the old account is moved');

  await login(t, 'team.d@aura.test'); // signs up first, under the default sponsor: comes back under the boss
  const c = await login(t, 'team.c@aura.test', 'inviter'); // joined with someone else's invite link, then moves theirs
  await req('POST', '/api/me/legacy/claim', c.cookie);
  const moved = (await req('POST', '/api/me/legacy/claim', boss.cookie)).json();
  assert.equal(moved.claimed.email, 'team.boss@aura.test');
  await login(t, 'team.b@aura.test'); // signs up after the boss moved, has not moved their own yet

  const d = await downline();
  const real = new Map(d.members.map((m) => [m.key, m]));
  const dKey = [...real.values()].find((m) => m.generation === 1)?.key;
  assert.ok(dKey, 'team.d is in the real team');
  const by = new Map(d.oldTeam.map((m) => [m.label, m]));
  const mask = (e) => `${e[0]}${'*'.repeat(Math.max(2, Math.min(5, e.split('@')[0].length - 1)))}@${e.split('@')[1]}`;
  const a = by.get(mask('team.a@aura.test'));
  // Masks collide (t*****@aura.test): check by status and shape instead of by label alone.
  const statuses = d.oldTeam.map((m) => [m.generation, m.status, m.parent === null ? 'you' : real.has(m.parent) ? 'real' : 'stand-in']).sort();
  assert.deepEqual(statuses, [
    [1, 'joined', 'you'], // team.b
    [1, 'not_joined', 'you'], // team.a
    [1, 'not_joined', 'you'], // team.e
    [1, 'other_team', 'you'], // team.c
    [2, 'not_joined', 'real'], // team.d1, under team.d who is here
    [2, 'not_joined', 'stand-in'], // team.a1, under team.a who is not
  ].sort());
  assert.ok(a, 'the old email is shown masked');
  assert.equal(d.oldTeam.find((m) => m.generation === 2 && real.has(m.parent)).parent, dKey);
  assert.ok(d.oldTeam.every((m) => /^o\d+$/.test(m.key) && m.active === false));
  assert.ok(!JSON.stringify(d).includes('team.'), 'no full email in the answer');
  assert.equal(d.members.length, 1, 'stand-ins are not counted as team members');

  // Staff can switch the old team off: it is then never sent.
  await patch({ oldTeamVisible: false });
  assert.deepEqual((await downline()).oldTeam, []);
  await patch({ oldTeamVisible: true });
  assert.ok((await downline()).oldTeam.length > 0);
});

test('migration campaign: an old Silver or Gold account gets free membership from the moment it is moved; Leather does not', async () => {
  await importAs(legacyCookie, archive([
    { email: 'camp.gold@aura.test', tier: 'GOLD' },
    { email: 'camp.leather@aura.test', tier: 'LEATHER' },
    { email: 'camp.silver@aura.test', tier: 'SILVER' },
  ]));
  // Same-email move: free membership starts now.
  const gold = await login(t, 'camp.gold@aura.test');
  const st = (await req('GET', '/api/me/legacy', gold.cookie)).json();
  assert.equal(st.match.freeMembershipDays, 30);
  const before = Date.now();
  const moved = (await req('POST', '/api/me/legacy/claim', gold.cookie)).json();
  assert.equal(moved.request.status, 'approved');
  assert.match(moved.request.messages.at(-1).body, /30 days of free membership/);
  const g = await userByEmail('camp.gold@aura.test');
  const until = new Date(g.membership_expires_at).getTime();
  assert.ok(Math.abs(until - (before + 30 * 86_400_000)) < 120_000, 'thirty days from the move');
  assert.equal((await req('GET', '/api/me', gold.cookie)).json().membership.active, true);
  assert.equal((await one("SELECT COUNT(*) AS n FROM purchases WHERE user_id = ?", [g.id])).n, 0, 'nothing bought, so no commission');

  // Leather: no free membership.
  const leather = await login(t, 'camp.leather@aura.test');
  assert.equal((await req('GET', '/api/me/legacy', leather.cookie)).json().match.freeMembershipDays, 0);
  await req('POST', '/api/me/legacy/claim', leather.cookie);
  assert.equal((await userByEmail('camp.leather@aura.test')).membership_expires_at, null);

  // Staff approval: added to a membership already running; the dialog's plan says so first.
  const silverId = await makeUser(t, { email: 'camp.silver.new@x.com' });
  const running = new Date(Date.now() + 10 * 86_400_000);
  await t.db.query('UPDATE users SET membership_expires_at = ? WHERE id = ?', [running, silverId]);
  const l = await one("SELECT id FROM legacy_members WHERE email = 'camp.silver@aura.test'");
  const plan = (await req('POST', '/api/admin/legacy/preview', legacyCookie, { userId: silverId, legacyId: l.id })).json().plan;
  assert.equal(plan.freeMembershipDays, 30);
  const ok = await req('POST', '/api/admin/legacy/apply', legacyCookie, { userId: silverId, legacyId: l.id, note: 'ID matched' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().applied.freeMembership.days, 30);
  const s = await one('SELECT membership_expires_at FROM users WHERE id = ?', [silverId]);
  assert.ok(Math.abs(new Date(s.membership_expires_at).getTime() - (running.getTime() + 30 * 86_400_000)) < 2000);
});

test('rejecting a request tells the member why, and they may start a new one; dismissing hides the onboarding step', async () => {
  const { cookie } = await login(t, 'wrong.person@x.com');
  const r = (await req('POST', '/api/me/legacy/requests', cookie, { oldEmail: 'oldkid2@aura.test', contact: 'line: wp' })).json();
  const rej = await req('POST', `/api/admin/legacy/requests/${r.request.id}/reject`, legacyCookie, { reason: 'The ID did not match the old account.' });
  assert.equal(rej.statusCode, 200);
  const mine = (await req('GET', '/api/me/legacy', cookie)).json();
  assert.equal(mine.request.status, 'rejected');
  assert.match(mine.request.decisionNote, /did not match/);
  assert.equal((await req('POST', `/api/me/legacy/requests/${r.request.id}/messages`, cookie, { body: 'hi' })).statusCode, 400);
  assert.equal((await req('POST', '/api/me/legacy/requests', cookie, { oldEmail: 'oldkid2@aura.test', contact: 'line: wp' })).statusCode, 200);

  const fresh = await login(t, 'brand.new@x.com');
  assert.equal((await req('GET', '/api/me', fresh.cookie)).json().legacyPrompt, true);
  await req('POST', '/api/me/legacy/dismiss', fresh.cookie);
  assert.equal((await req('GET', '/api/me', fresh.cookie)).json().legacyPrompt, false);

  const staffMe = (await req('GET', '/api/me', legacyCookie)).json();
  assert.equal(staffMe.legacyPrompt, false, 'staff never see the step');
});

test('the old panel disagrees on a referral: the member\'s own "Referred by" wins over another account\'s list', async () => {
  await patch({ legacyAutoClaim: true });
  // rin's own old account says alli invited her; other's old list of direct referrals also names her.
  await importAs(legacyCookie, archive([
    { email: 'rin.old@aura.test', alli: 1, sponsor: 'alli.old@aura.test' },
    { email: 'alli.old@aura.test', alli: 1 },
    { email: 'other.old@aura.test', alli: 1, kids: ['rin.old@aura.test'] },
  ]));
  const rin = await login(t, 'rin.old@aura.test');
  await req('POST', '/api/me/legacy/claim', rin.cookie);
  const rinId = (await userByEmail('rin.old@aura.test')).id;
  assert.equal(Number((await userByEmail('rin.old@aura.test')).sponsor_id), khomsan, 'alli is not here yet');

  // other moves first: rin is not pulled under them, because her own old account names alli.
  const other = await login(t, 'other.old@aura.test');
  const claimOther = await req('POST', '/api/me/legacy/claim', other.cookie);
  assert.equal(claimOther.statusCode, 200, claimOther.body);
  assert.equal(Number((await userByEmail('rin.old@aura.test')).sponsor_id), khomsan);

  // alli (the real upline) signs up after her and moves: rin comes back under alli.
  const alli = await login(t, 'alli.old@aura.test');
  await req('POST', '/api/me/legacy/claim', alli.cookie);
  const alliId = (await userByEmail('alli.old@aura.test')).id;
  assert.equal(Number((await userByEmail('rin.old@aura.test')).sponsor_id), alliId);
  assert.equal((await one('SELECT COUNT(*) AS n FROM sponsor_changes WHERE user_id = ? AND to_sponsor_id = ?', [rinId, alliId])).n, 1);
});

test('fixing old sponsors: members left under the default sponsor go back under an upline who joined later', async () => {
  await importAs(legacyCookie, archive([
    { email: 'up.old@aura.test', alli: 1 },
    { email: 'down.default@aura.test', alli: 1, sponsor: 'up.old@aura.test' },
    { email: 'down.house@aura.test', alli: 1, sponsor: 'up.old@aura.test' },
    { email: 'down.friend@aura.test', alli: 1, sponsor: 'up.old@aura.test' },
    { email: 'down.pulled@aura.test', alli: 1, sponsor: 'up.old@aura.test' },
  ]));
  const pal = await makeUser(t, { email: 'pal@x.com', username: 'pal' });
  const elsewhere = await makeUser(t, { email: 'elsewhere@x.com', username: 'elsewhere' });
  await login(t, 'down.default@aura.test'); // no invite link: the default sponsor
  await login(t, 'down.house@aura.test', 'khomsan'); // the default sponsor's own invite link
  await login(t, 'down.friend@aura.test', 'pal'); // a personal invite link: never replaced
  // Placed by an earlier move from someone else's list (before the fix above).
  const pulled = await makeUser(t, { email: 'down.pulled@aura.test', sponsorId: elsewhere });
  await t.db.query("UPDATE users SET sponsor_source = 'legacy' WHERE id = ?", [pulled]);
  // The upline signs up after them and never moves their old account (or the move waits for staff).
  await login(t, 'up.old@aura.test');
  const up = (await userByEmail('up.old@aura.test')).id;

  const pre = await req('GET', '/api/admin/legacy/sponsor-repairs', legacyCookie);
  assert.equal(pre.statusCode, 200, pre.body);
  const fixEmails = pre.json().fix.map((x) => x.email);
  for (const e of ['down.default@aura.test', 'down.house@aura.test', 'down.pulled@aura.test']) assert.ok(fixEmails.includes(e), e);
  const friend = pre.json().skipped.find((x) => x.email === 'down.friend@aura.test');
  assert.equal(friend?.why, 'joined with an invite link');
  assert.equal(pre.json().fix.find((x) => x.email === 'down.default@aura.test').oldSponsor.id, up);
  assert.equal(Number((await userByEmail('down.default@aura.test')).sponsor_id), khomsan, 'the preview moves nobody');

  assert.notEqual((await req('POST', '/api/admin/legacy/sponsor-repairs', legacyCookie, {})).statusCode, 200, 'superadmin only');
  const done = await req('POST', '/api/admin/legacy/sponsor-repairs', superCookie, {});
  assert.equal(done.statusCode, 200, done.body);
  for (const e of ['down.default@aura.test', 'down.house@aura.test', 'down.pulled@aura.test']) {
    const u = await userByEmail(e);
    assert.equal(Number(u.sponsor_id), up, e);
    assert.equal(u.sponsor_source, 'legacy');
  }
  assert.equal(Number((await userByEmail('down.friend@aura.test')).sponsor_id), pal);
  const [[change]] = await t.db.query("SELECT from_sponsor_id, reason FROM sponsor_changes WHERE user_id = ? ORDER BY id DESC LIMIT 1", [(await userByEmail('down.house@aura.test')).id]);
  assert.equal(Number(change.from_sponsor_id), khomsan);
  assert.match(change.reason, /repair/);
  assert.ok((await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'legacy.repair_sponsors'")).n >= 1);

  const after = (await req('GET', '/api/admin/legacy/sponsor-repairs', legacyCookie)).json();
  assert.ok(!after.fix.some((x) => x.email.startsWith('down.')), 'nothing left to fix for them');
});

test('ledger still matches balances after everything moved', async () => {
  const [rows] = await t.db.query(
    `SELECT b.user_id, b.available, COALESCE(SUM(l.amount),0) AS total FROM balances b LEFT JOIN ledger_entries l ON l.user_id = b.user_id
      GROUP BY b.user_id, b.available HAVING b.available <> total`,
  );
  assert.deepEqual(rows, []);
});

test('the AURA RUN step off at sign-up: new members get a notice that opens it, and staff can send it once to members who never answered', async () => {
  const notices = async (email) => (await t.db.query(
    "SELECT n.title, n.link FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = ? AND n.kind = 'legacy' ORDER BY n.id", [email],
  ))[0];
  await importAs(legacyCookie, archive([{ email: 'step.found@aura.test' }]));

  // On (the default): the app shows the step at sign-up and no notice is sent.
  const before = await login(t, 'step.on@x.com');
  assert.equal((await req('GET', '/api/me', before.cookie)).json().legacyAtSignup, true);
  assert.equal((await notices('step.on@x.com')).length, 0);

  // Off: not shown at sign-up; the notice opens it. A matching email is told its old account was found.
  const off = await req('PUT', '/api/admin/settings', superCookie, { config: { legacyStepAtSignup: false } });
  assert.equal(off.statusCode, 200, off.body);
  const fresh = await login(t, 'step.new@x.com');
  const me = (await req('GET', '/api/me', fresh.cookie)).json();
  assert.equal(me.legacyAtSignup, false);
  assert.equal(me.legacyPrompt, true, 'the step stays open, so the notice can open it');
  assert.deepEqual(await notices('step.new@x.com'), [{ title: 'Were you an AURA RUN member?', link: '/onboarding/legacy' }]);
  await login(t, 'step.found@aura.test');
  assert.deepEqual((await notices('step.found@aura.test')).map((n) => n.title), ['We found your AURA RUN account']);
  while (await sendOutbox(t.ctx) > 0); // the outbox goes 20 at a time
  assert.ok(t.sent.some((m) => m.to === 'step.new@x.com' && /Were you an AURA RUN member/.test(m.subject)), 'emailed too');
  // Signing in again sends nothing more.
  await login(t, 'step.new@x.com');
  assert.equal((await notices('step.new@x.com')).length, 1);

  // Staff: the one-time send reaches members who never answered and were not sent it; not staff, not ones who answered.
  await makeUser(t, { email: 'step.old@x.com', username: 'step_old' });
  const answered = await makeUser(t, { email: 'step.done@x.com', username: 'step_done' });
  await t.db.query('UPDATE users SET legacy_prompted_at = UTC_TIMESTAMP() WHERE id = ?', [answered]);
  const count = (await req('GET', '/api/admin/legacy/notify-unanswered', legacyCookie)).json();
  assert.ok(count.members >= 1);
  const sent = (await req('POST', '/api/admin/legacy/notify-unanswered', legacyCookie, {})).json();
  assert.equal(sent.sent, count.members);
  assert.equal((await notices('step.old@x.com')).length, 1);
  assert.equal((await notices('step.done@x.com')).length, 0, 'answered the step');
  assert.equal((await notices('helper@x.com')).length, 0, 'staff');
  assert.equal((await notices('step.new@x.com')).length, 1, 'already sent at sign-up');
  assert.deepEqual((await req('GET', '/api/admin/legacy/notify-unanswered', legacyCookie)).json(), { members: 0, matches: 0 });
  assert.equal((await req('POST', '/api/admin/legacy/notify-unanswered', legacyCookie, {})).json().sent, 0, 'nobody twice');

  await patch({ legacyStepAtSignup: true });
});

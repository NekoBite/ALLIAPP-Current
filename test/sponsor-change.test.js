import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, makeUser, staffLogin } from './helpers.js';
import { changeSponsor } from '../src/services/sponsor.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const one = async (sql, args) => (await t.db.query(sql, args))[0][0];
const user = (id) => one('SELECT * FROM users WHERE id = ?', [id]);
const run = (input) => changeSponsor(t.ctx, input);

/** old ← member ← kid ← grandkid, and a separate new sponsor. */
async function tree(tag, { newSponsorActive = true } = {}) {
  const oldSponsor = await makeUser(t, { email: `old.${tag}@x.com`, username: `old_${tag}`, activeDays: 30 });
  const member = await makeUser(t, { email: `member.${tag}@x.com`, username: `member_${tag}`, sponsorId: oldSponsor, activeDays: 30 });
  const kid = await makeUser(t, { email: `kid.${tag}@x.com`, username: `kid_${tag}`, sponsorId: member });
  const grandkid = await makeUser(t, { email: `grandkid.${tag}@x.com`, username: `grandkid_${tag}`, sponsorId: kid });
  const sponsor = await makeUser(t, { email: `new.${tag}@x.com`, username: `new_${tag}`, activeDays: newSponsorActive ? 30 : null });
  return { oldSponsor, member, kid, grandkid, sponsor };
}

test('without apply it only shows what would change, and changes nothing', async () => {
  const x = await tree('dry');
  const r = await run({ member: 'member_dry', sponsor: 'new_dry' });
  assert.equal(r.applied, false);
  assert.equal(r.member.username, 'member_dry');
  assert.equal(r.from.username, 'old_dry');
  assert.equal(r.to.username, 'new_dry');
  assert.equal(r.team, 2, 'their kid and grandkid');
  assert.deepEqual(r.uplineBefore.map((u) => u.username), ['old_dry']);
  assert.deepEqual(r.uplineAfter.map((u) => u.username), ['new_dry']);
  assert.equal(Number((await user(x.member)).sponsor_id), x.oldSponsor);
  assert.equal((await one('SELECT COUNT(*) AS n FROM sponsor_changes WHERE user_id = ?', [x.member])).n, 0);
});

test('apply moves only this member: their team stays under them, and it is recorded', async () => {
  const x = await tree('go');
  const r = await run({ member: 'member_go', sponsor: 'new_go', reason: 'Asked by the member on LINE', apply: true });
  assert.equal(r.applied, true);
  const m = await user(x.member);
  assert.equal(Number(m.sponsor_id), x.sponsor);
  assert.equal(m.sponsor_source, 'manual');
  assert.equal(Number((await user(x.kid)).sponsor_id), x.member, 'their team did not move');
  assert.equal(Number((await user(x.grandkid)).sponsor_id), x.kid);
  assert.equal(Number((await user(x.oldSponsor)).sponsor_id || 0), 0, 'the old sponsor was not touched');

  const c = await one('SELECT * FROM sponsor_changes WHERE user_id = ?', [x.member]);
  assert.equal(c.source, 'manual');
  assert.equal(Number(c.from_sponsor_id), x.oldSponsor);
  assert.equal(Number(c.to_sponsor_id), x.sponsor);
  assert.equal(c.reason, 'Asked by the member on LINE');
  const a = await one("SELECT details FROM audit_log WHERE action = 'members.sponsor_changed' ORDER BY id DESC LIMIT 1");
  const d = typeof a.details === 'string' ? JSON.parse(a.details) : a.details;
  assert.deepEqual([d.member, d.from, d.to, d.team, d.via], ['member_go', 'old_go', 'new_go', 2, 'command line']);
});

test('a member and a sponsor can each be given as a username, an @username or an email', async () => {
  const x = await tree('names');
  const r = await run({ member: 'MEMBER.names@x.com', sponsor: '@new_names', apply: true });
  assert.equal(r.applied, true);
  assert.equal(Number((await user(x.member)).sponsor_id), x.sponsor);
});

test('a member with no sponsor can be given one; the new sponsor\'s own upline earns too', async () => {
  const top = await makeUser(t, { email: 'top.up@x.com', username: 'top_up', activeDays: 30 });
  const mid = await makeUser(t, { email: 'mid.up@x.com', username: 'mid_up', sponsorId: top, activeDays: 30 });
  const orphan = await makeUser(t, { email: 'orphan.up@x.com', username: 'orphan_up' });
  const r = await run({ member: 'orphan_up', sponsor: 'mid_up', apply: true });
  assert.equal(r.from, null);
  assert.deepEqual(r.uplineBefore, []);
  assert.deepEqual(r.uplineAfter.map((u) => u.username), ['mid_up', 'top_up']);
  assert.equal(Number((await user(orphan)).sponsor_id), mid);
});

test('refused: unknown member, unknown sponsor, the same person, already under that sponsor, a loop', async () => {
  const x = await tree('no');
  await assert.rejects(run({ member: 'nobody_here', sponsor: 'new_no', apply: true }), /No member "nobody_here"/);
  await assert.rejects(run({ member: 'member_no', sponsor: 'nobody_here', apply: true }), /No member "nobody_here" to be the new sponsor/);
  await assert.rejects(run({ member: 'member_no', sponsor: 'member.no@x.com', apply: true }), /own sponsor/);
  await assert.rejects(run({ member: 'member_no', sponsor: 'old_no', apply: true }), /already under/);
  // grandkid is in member's own team: making them member's sponsor would be a loop.
  await assert.rejects(run({ member: 'member_no', sponsor: 'grandkid_no', apply: true }), /loop/);
  await assert.rejects(run({ member: 'member_no', sponsor: 'kid_no' }), /loop/, 'a preview refuses it too');
  assert.equal(Number((await user(x.member)).sponsor_id), x.oldSponsor, 'nothing moved');
  assert.equal((await one('SELECT COUNT(*) AS n FROM sponsor_changes WHERE user_id = ?', [x.member])).n, 0);
});

test('warns when the new sponsor has no active membership or is suspended, but still allows it', async () => {
  const x = await tree('warn', { newSponsorActive: false });
  await t.db.query("UPDATE users SET suspended_at = UTC_TIMESTAMP() WHERE id = ?", [x.sponsor]);
  const r = await run({ member: 'member_warn', sponsor: 'new_warn' });
  assert.ok(r.warnings.some((w) => /no active membership/.test(w)));
  assert.ok(r.warnings.some((w) => /suspended/.test(w)));
});

test('a hand-set sponsor is never replaced by moving an old AURA RUN account over', async () => {
  const x = await tree('keep');
  await run({ member: 'member_keep', sponsor: 'new_keep', apply: true });
  assert.equal(Number((await user(x.member)).sponsor_id), x.sponsor);

  // The old-account move only replaces default, old-account or empty sponsors: 'manual' is none of them.
  const { cookie } = await (async () => {
    await makeUser(t, { email: 'legacy.staff@x.com', username: 'legacy_staff' });
    return staffLogin(t, 'legacy.staff@x.com', { role: 'superadmin' });
  })();
  const archive = {
    format: 'aura-archive', version: 1, source: 'https://old.example', capturedAt: '2026-11-20T03:00:00.000Z',
    counts: { members: 2 }, checks: { noProfile: [], sponsorNotInSponsorsReferralList: [], problems: [] },
    members: [
      { id: 1, email: 'old.keep@x.com', tier: 'LEATHER', status: 'ACTIVE', verified: true, registered: '2026-06-11T13:54:27', alli: 0, usdt: 0, sponsorEmail: null, wallet: null, referralEarned: 0, commissionCount: 0, questsDone: 0, starsEarned: 0, directReferrals: [], commissionsEarned: [], withdrawals: [], upgrades: [], transactions: [], truncated: null, inList: true, profileRead: true, profileWarnings: [] },
      { id: 2, email: 'member.keep@x.com', tier: 'SILVER', status: 'ACTIVE', verified: true, registered: '2026-06-11T13:54:27', alli: 10, usdt: 0, sponsorEmail: 'old.keep@x.com', wallet: null, referralEarned: 0, commissionCount: 0, questsDone: 0, starsEarned: 0, directReferrals: [], commissionsEarned: [], withdrawals: [], upgrades: [], transactions: [], truncated: null, inList: true, profileRead: true, profileWarnings: [] },
    ],
    commissions: [], raw: {},
  };
  const imp = await t.app.inject({ method: 'POST', url: '/api/admin/legacy/import', headers: { cookie }, payload: { archive, fileName: 'a.json' } });
  assert.equal(imp.statusCode, 200, imp.body);
  const legacy = await one("SELECT id FROM legacy_members WHERE email = 'member.keep@x.com'");
  const applied = await t.app.inject({ method: 'POST', url: '/api/admin/legacy/apply', headers: { cookie }, payload: { userId: x.member, legacyId: legacy.id, note: 'test', options: { sponsor: true } } });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(Number((await user(x.member)).sponsor_id), x.sponsor, 'the old sponsor did not replace the hand-set one');
  assert.equal((await user(x.member)).sponsor_source, 'manual');
});

test('the back office lists the change on the member\'s page', async () => {
  const x = await tree('page');
  await run({ member: 'member_page', sponsor: 'new_page', reason: 'Checked on LINE', apply: true });
  await makeUser(t, { email: 'viewer@x.com', username: 'viewer' });
  const { cookie } = await staffLogin(t, 'viewer@x.com', { role: 'admin', permissions: ['members.view'] });
  const res = await t.app.inject({ method: 'GET', url: `/api/admin/members/${x.member}`, headers: { cookie } });
  assert.equal(res.statusCode, 200, res.body);
  const d = res.json();
  assert.equal(d.member.sponsor_source, 'manual');
  assert.equal(d.sponsorChanges[0].to_sponsor, 'new_page');
  assert.equal(d.sponsorChanges[0].source, 'manual');
  assert.equal(d.sponsorChanges[0].reason, 'Checked on LINE');
});

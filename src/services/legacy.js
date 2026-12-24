import { orderBy } from '../lib/sort.js';
import { createHash } from 'node:crypto';
import { isAddress } from 'ethers';
import { withTx } from '../db.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { audit } from './audit.js';
import { currentSettings, ValidationError, SHOE_TIERS } from './settings.js';
import { STAFF_ROLES } from './staff.js';
import { moveSponsor, defaultSponsorUser } from './sponsor.js';
import { notify as notifyMember, maskEmail } from './notify.js';

/**
 * Old AURA RUN accounts.
 *
 * The archive (legacy_members, legacy_commissions) is what the browser-console script read from the old admin panel,
 * uploaded by staff. A member brings their old account over in one of two ways:
 *   - their new email IS the old account's email (they proved it with the sign-in code): they confirm in the app, and
 *     it moves at once when `legacyAutoClaim` is on and the old panel marked the account Verified; otherwise staff review;
 *   - they used another email on the old site, often one with no inbox: they send a request with what they remember,
 *     staff talk to them in the request's conversation (and by email to their new, verified address), find the old
 *     account in the archive and move it.
 * The old AURA RUN wallet never moves: its vendor held the keys and is gone. Its address is kept in the archive only
 * to help staff recognise a member. What moves is the member's team and their shoe.
 * Old balances (ALLI and USDT) do NOT move: they are kept in the archive as a record only.
 * Moving (`applyLegacy`) happens once per old account and once per new account, in one transaction: the shoe tier
 * if the old one was higher, and the sponsor tree (services/sponsor.js): the member goes back under their old
 * sponsor's new account, and their old direct referrals already here come back under them, but only members placed
 * under the default sponsor or under nobody: a sponsor chosen with an invite link is never replaced.
 * Sponsor and direct referrals come from the member's old profile page. When the archive has the member only from the
 * Members list (profile not read), neither is known: such an account is not moved automatically, and staff are told.
 * Migration campaign: an old Silver or Gold account also gets `legacyFreeMembershipDays` (Settings) of membership, from
 * the moment it is moved, added to any membership already running. No money moves and no commission is paid for it.
 * Commission the old system paid is history only (legacy_commissions).
 */

const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const TIER_RANK = { leather: 0, silver: 1, gold: 2 };
const MAX_LIST = 200;
const CHUNK = 200;

// ── reading the archive file ─────────────────────────────────────────────────────────────────

const cleanEmail = (v) => {
  const e = String(v ?? '').trim().toLowerCase();
  return e.length >= 3 && e.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(e) ? e : null;
};

/** A number (or numeric string) from the archive → a DECIMAL string, or null. Negative balances are refused (null). */
export function decimalOrNull(v, { allowNegative = false } = {}) {
  if (v === null || v === undefined || v === '') return null;
  let s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : String(v).replace(/,/g, '').trim();
  if (/e/i.test(s)) s = Number(s).toFixed(18);
  try {
    const u = toUnits(s);
    if (u < 0n && !allowNegative) return null;
    return fromUnits(u);
  } catch {
    return null;
  }
}

const intOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Math.floor(Number(v)) : null);

/** "2026-06-11T13:54:27" (the old panel's wall-clock time) → "2026-06-11 13:54:27", or null (also for an impossible date). */
const dateOrNull = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(v ?? ''));
  if (!m) return null;
  const [y, mo, d, h = '00', mi = '00', s = '00'] = m.slice(1);
  const days = new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate();
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > days || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
};
/** A date the file has but that cannot be a real one ("2026-21-11": day and month read the wrong way round). */
const impossibleDate = (v) => v !== null && v !== undefined && v !== '' && dateOrNull(v) === null;

const short = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));
const list = (v) => (Array.isArray(v) ? v.slice(0, MAX_LIST) : []);

function memberRow(m) {
  const email = cleanEmail(m?.email);
  if (!email) return null;
  return {
    email,
    aura_id: short(m.id, 40),
    tier: short(m.tier ? String(m.tier).toUpperCase() : null, 16),
    status: short(m.status ? String(m.status).toUpperCase() : null, 16),
    verified: m.verified === true ? 1 : m.verified === false ? 0 : null,
    registered_at: dateOrNull(m.registered),
    alli_balance: decimalOrNull(m.alli),
    usdt_balance: decimalOrNull(m.usdt),
    referral_earned: decimalOrNull(m.referralEarned),
    commission_count: intOrNull(m.commissionCount),
    quests_done: intOrNull(m.questsDone),
    stars_earned: intOrNull(m.starsEarned),
    wallet: short(m.wallet, 64),
    sponsor_email: cleanEmail(m.sponsorEmail),
    direct_referrals: list(m.directReferrals).length,
    profile: JSON.stringify({
      directReferrals: list(m.directReferrals).map((r) => ({ email: cleanEmail(r?.email), tier: short(r?.tier, 16), commission: short(r?.commission, 8) })),
      commissionsEarned: list(m.commissionsEarned),
      withdrawals: list(m.withdrawals),
      upgrades: list(m.upgrades),
      transactions: list(m.transactions),
      truncated: m.truncated ?? null,
      warnings: list(m.profileWarnings),
      profileRead: m.profileRead !== false,
    }),
  };
}

function commissionRow(c) {
  const ben = cleanEmail(c?.beneficiary);
  const src = cleanEmail(c?.source);
  if (!ben || !src) return null;
  const at = dateOrNull(c.at);
  const generation = intOrNull(c.generation);
  const percent = decimalOrNull(c.percent);
  const amount = decimalOrNull(c.amount);
  const status = short(c.status ? String(c.status).toUpperCase() : null, 16);
  const row_hash = createHash('sha256').update([at, ben, src, generation, percent, amount, c.atRaw ?? ''].join('|')).digest('hex');
  return { at, beneficiary_email: ben, source_email: src, generation: generation !== null && generation <= 255 ? generation : null, percent: percent !== null && toUnits(percent) < toUnits('100000') ? percent : null, amount, status, row_hash };
}

/**
 * Adds an archive file (the JSON the console script downloads) to the archive. Re-importing a newer file updates each
 * member's snapshot; commission rows already there are kept once. Old accounts already moved keep their snapshot too,
 * so what a member was given stays explainable. Returns the counts.
 */
export async function importArchive(ctx, actor, archive, { fileName = null, ip = null } = {}) {
  if (!archive || typeof archive !== 'object' || archive.format !== 'aura-archive') {
    throw new ValidationError('That is not an AURA archive file (aura-archive-<date>.json from the console script)');
  }
  if (archive.version !== 1) throw new ValidationError(`This archive is version ${archive.version}; only version 1 is understood`);
  if (!Array.isArray(archive.members)) throw new ValidationError('The archive has no members list');
  // An older console script read every date day first; in a browser that shows month first that gives
  // dates like "2026-21-11". Refuse the file rather than store wrong dates (or none).
  const badDates = archive.members.filter((m) => impossibleDate(m?.registered)).length
    + (Array.isArray(archive.commissions) ? archive.commissions.filter((c) => impossibleDate(c?.at)).length : 0);
  if (badDates) {
    throw new ValidationError(`${badDates} dates in this file are impossible (day and month read the wrong way round by an older console script). Download the file again with the current console-archive.js (run window.AURA_ARCHIVE = { exportOnly: true } first, then paste the script) and import that one`);
  }

  const rows = [];
  const skipped = [];
  const seen = new Set();
  for (const m of archive.members) {
    const r = memberRow(m);
    if (!r) { skipped.push(String(m?.email ?? '(no email)').slice(0, 80)); continue; }
    if (seen.has(r.email)) continue;
    seen.add(r.email);
    rows.push(r);
  }
  const commissions = (Array.isArray(archive.commissions) ? archive.commissions : []).map(commissionRow).filter(Boolean);

  const counts = await withTx(ctx.db, async (conn) => {
    const [imp] = await conn.query(
      'INSERT INTO legacy_imports (created_by, file_name, source, captured_at) VALUES (?, ?, ?, ?)',
      [actor?.id ?? null, short(fileName, 200), short(archive.source, 200), dateOrNull(archive.capturedAt)],
    );
    const importId = imp.insertId;
    let added = 0;
    let updated = 0;
    let keptClaimed = 0;
    let profilesFilled = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const [existing] = await conn.query('SELECT email, claimed_user_id, profile FROM legacy_members WHERE email IN (?)', [chunk.map((r) => r.email)]);
      const known = new Map(existing.map((e) => [e.email.toLowerCase(), e]));
      const fresh = chunk.filter((r) => !known.has(r.email) || !known.get(r.email).claimed_user_id);
      keptClaimed += chunk.length - fresh.length;
      // A moved account keeps its figures, but one moved before its profile page was read gets its sponsor and team
      // now: "Old sponsors to fix" then puts the member (and their old team) in the right place.
      for (const r of chunk) {
        const e = known.get(r.email);
        if (!e?.claimed_user_id || profileRead(e) || !parseJson(r.profile).profileRead) continue;
        await conn.query('UPDATE legacy_members SET sponsor_email = ?, direct_referrals = ?, profile = ? WHERE email = ?', [r.sponsor_email, r.direct_referrals, r.profile, r.email]);
        profilesFilled += 1;
      }
      added += fresh.filter((r) => !known.has(r.email)).length;
      updated += fresh.filter((r) => known.has(r.email)).length;
      if (!fresh.length) continue;
      const cols = Object.keys(fresh[0]);
      await conn.query(
        `INSERT INTO legacy_members (${cols.join(', ')}, import_id) VALUES ?
         ON DUPLICATE KEY UPDATE ${cols.filter((c) => c !== 'email').map((c) => `${c} = VALUES(${c})`).join(', ')}, import_id = VALUES(import_id)`,
        [fresh.map((r) => [...cols.map((c) => r[c]), importId])],
      );
    }
    let commissionsAdded = 0;
    for (let i = 0; i < commissions.length; i += CHUNK) {
      const chunk = commissions.slice(i, i + CHUNK);
      const cols = Object.keys(chunk[0]);
      const [res] = await conn.query(
        `INSERT IGNORE INTO legacy_commissions (${cols.join(', ')}, import_id) VALUES ?`,
        [chunk.map((r) => [...cols.map((c) => r[c]), importId])],
      );
      commissionsAdded += res.affectedRows;
    }
    const result = {
      importId, members: rows.length, added, updated, keptClaimed, profilesFilled, skipped: skipped.length, skippedEmails: skipped.slice(0, 50),
      commissions: commissions.length, commissionsAdded, fileCounts: archive.counts ?? null,
      fileChecks: archive.checks ? { noProfile: list(archive.checks.noProfile).length, sponsorMismatch: list(archive.checks.sponsorNotInSponsorsReferralList).length, problems: list(archive.checks.problems).length } : null,
    };
    await conn.query('UPDATE legacy_imports SET counts = ? WHERE id = ?', [JSON.stringify(result), importId]);
    return result;
  });
  await audit(ctx.db, { actorId: actor?.id ?? null, ip, action: 'legacy.import', details: { ...counts, skippedEmails: undefined, fileName } });
  return counts;
}

// ── shapes ────────────────────────────────────────────────────────────────────────────────────

const num = (v) => (v === null || v === undefined ? null : fromUnits(toUnits(v)));
const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/** What a member is shown about an old account (their own, by email): no ids, no other members' emails. */
function memberView(l) {
  return {
    email: l.email,
    tier: l.tier,
    registeredAt: l.registered_at,
    alli: num(l.alli_balance) ?? '0',
    usdt: num(l.usdt_balance) ?? '0',
    referralEarned: num(l.referral_earned),
    questsDone: l.quests_done,
    // null: the archive does not have this account's profile page, so the number is not known.
    directReferrals: profileRead(l) ? l.direct_referrals : null,
  };
}

function staffView(l) {
  return {
    id: l.id, email: l.email, auraId: l.aura_id, tier: l.tier, status: l.status, verified: l.verified === null ? null : !!l.verified,
    registeredAt: l.registered_at, alli: num(l.alli_balance), usdt: num(l.usdt_balance), referralEarned: num(l.referral_earned),
    commissionCount: l.commission_count, questsDone: l.quests_done, starsEarned: l.stars_earned, wallet: l.wallet,
    sponsorEmail: l.sponsor_email, directReferrals: l.direct_referrals, claimedUserId: l.claimed_user_id, claimedAt: l.claimed_at,
    claimedBy: l.claimed_email ?? null,
  };
}

// ── what moving an old account would do ───────────────────────────────────────────────────────

/** The new account of the person who had old account `email`: the one it was moved to, or the one with the same email. */
async function newAccountFor(conn, email) {
  const [[byClaim]] = await conn.query(
    'SELECT u.id, u.username, u.email, u.role, u.sponsor_id, u.sponsor_source FROM legacy_members l JOIN users u ON u.id = l.claimed_user_id WHERE l.email = ?',
    [email],
  );
  if (byClaim) return byClaim;
  const [[byEmail]] = await conn.query('SELECT id, username, email, role, sponsor_id, sponsor_source FROM users WHERE email = ?', [email]);
  return byEmail ?? null;
}

/**
 * Whether a member's sponsor may be replaced by their old AURA RUN sponsor: not staff, and placed there by the system
 * rather than by someone the member chose. That is: no sponsor; the default sponsor's placement; an earlier old-account
 * move (`legacy`), which may have come from another member's referral list rather than the member's own "Referred by";
 * or the default sponsor's own invite link (`defaultId`): the house link says nothing about who really brought them.
 * A personal invite link from anyone else is never replaced.
 */
const movable = (u, defaultId = null) => !STAFF_ROLES.includes(u.role) && (
  !u.sponsor_id
  || u.sponsor_source === 'default'
  || u.sponsor_source === 'legacy'
  || (u.sponsor_source === 'invite' && defaultId !== null && Number(u.sponsor_id) === Number(defaultId))
);
const notMovableWhy = (u) => (STAFF_ROLES.includes(u.role) ? 'staff' : 'joined with an invite link');

/** Days of free membership moving this old account gives: the campaign's days for an old Silver or Gold account. */
function freeMembershipDays(legacy, config) {
  const tier = String(legacy.tier ?? '').toLowerCase();
  return (tier === 'silver' || tier === 'gold') ? Math.max(0, Number(config.legacyFreeMembershipDays) || 0) : 0;
}

/**
 * Whether a member's own same-email move happens at once (the sign-in code proved the email): with `legacyAutoClaim`
 * on, when the archive knows the account's sponsor and team, and when the old panel marked it Verified or
 * `legacyAutoClaimUnverified` is on. Otherwise staff move it.
 */
const selfMoves = (config, verified, read) => !!config.legacyAutoClaim && !!read && (verified !== 0 || config.legacyAutoClaimUnverified !== false);

/** Whether the archive has this old account's profile page (where its sponsor and direct referrals are read). */
const profileRead = (legacy) => (parseJson(legacy.profile) ?? {}).profileRead !== false;

/**
 * The plan for moving old account `legacy` to member `user`: tier, sponsor, downline. Read-only.
 * `profileRead` false: the archive has this account only from the Members list, so its sponsor and team are unknown.
 */
export async function planApply(conn, user, legacy) {
  const { config } = await currentSettings(conn);
  const defaultId = (await defaultSponsorUser(conn, config))?.id ?? null;
  const plan = {
    profileRead: profileRead(legacy),
    // Days of free membership the move gives (the migration campaign), 0 when none.
    freeMembershipDays: freeMembershipDays(legacy, config),
    tier: null,
    sponsor: null,
    sponsorNote: null,
    downline: [],
    downlineSkipped: [],
  };
  const oldTier = String(legacy.tier ?? '').toLowerCase();
  if (SHOE_TIERS.includes(oldTier) && TIER_RANK[oldTier] > TIER_RANK[user.shoe_tier ?? 'leather']) plan.tier = { from: user.shoe_tier, to: oldTier };

  if (legacy.sponsor_email) {
    const s = await newAccountFor(conn, legacy.sponsor_email);
    if (!s) plan.sponsorNote = `Their old sponsor (${legacy.sponsor_email}) has no ALLI account yet. When that person moves their old account over, this member comes back under them.`;
    else if (Number(s.id) === Number(user.sponsor_id)) plan.sponsorNote = 'Already under their old sponsor.';
    else if (!movable(user, defaultId)) plan.sponsorNote = 'They joined with an invite link, so their sponsor stays as it is.';
    else plan.sponsor = { id: s.id, username: s.username, email: s.email, oldEmail: legacy.sponsor_email };
  } else if (!plan.profileRead) {
    plan.sponsorNote = 'Not known: the archive does not have this member\'s old profile page yet (that is where the sponsor is read). Import a newer archive first.';
  } else {
    plan.sponsorNote = 'The old account had no sponsor.';
  }

  const profile = parseJson(legacy.profile) ?? {};
  const [kids] = await conn.query('SELECT email FROM legacy_members WHERE sponsor_email = ?', [legacy.email]);
  const childEmails = new Set([...kids.map((k) => k.email.toLowerCase()), ...(profile.directReferrals ?? []).map((r) => r.email).filter(Boolean)]);
  for (const email of childEmails) {
    const c = await newAccountFor(conn, email);
    if (!c || Number(c.id) === Number(user.id)) continue;
    const item = { id: c.id, username: c.username, email: c.email, oldEmail: email };
    if (Number(c.sponsor_id) === Number(user.id)) continue;
    // The old panel's two records of a referral can disagree: this account's list of direct referrals, and the
    // child's own "Referred by". The child's own record wins, so a child it names under someone else stays out of
    // this move (they go to that sponsor instead). A child placed by an earlier move with no "Referred by" of their own
    // also stays: two old lists claim them, and staff decide.
    const [[own]] = await conn.query('SELECT sponsor_email FROM legacy_members WHERE email = ?', [email]);
    const ownSponsor = own?.sponsor_email?.toLowerCase() ?? null;
    if (ownSponsor && ownSponsor !== legacy.email.toLowerCase()) {
      plan.downlineSkipped.push({ ...item, why: `their own old account names another sponsor (${ownSponsor})` });
    } else if (!ownSponsor && c.sponsor_source === 'legacy') {
      plan.downlineSkipped.push({ ...item, why: 'already placed under another old sponsor who lists them' });
    } else if (movable(c, defaultId)) plan.downline.push(item);
    else plan.downlineSkipped.push({ ...item, why: notMovableWhy(c) });
  }
  return plan;
}

/**
 * Moves old account `legacyId` to member `userId`, once. `options` turn parts off: { tier, sponsor, downline }
 * (all on by default). Old balances never move. An account whose profile page the archive does not have (sponsor and
 * team unknown) is refused unless `options.incomplete` is true. `actor` is the staff member, or null when the member
 * moved their own (verified email match). Returns { applied, legacy }.
 */
export async function applyLegacy(ctx, actor, { userId, legacyId, requestId = null, options = {}, note = null, ip = null }) {
  const want = { tier: true, sponsor: true, downline: true, incomplete: false, ...options };
  const result = await withTx(ctx.db, async (conn) => {
    const [[user]] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!user) throw refuse(404, 'Member not found');
    if (STAFF_ROLES.includes(user.role)) throw new ValidationError('Old accounts move to member accounts, not staff accounts');
    const [[legacy]] = await conn.query('SELECT * FROM legacy_members WHERE id = ? FOR UPDATE', [legacyId]);
    if (!legacy) throw refuse(404, 'That old account is not in the archive');
    if (legacy.claimed_user_id) {
      throw refuse(409, Number(legacy.claimed_user_id) === Number(userId) ? 'This old account was already moved to this member' : 'This old account was already moved to another member');
    }
    const [[already]] = await conn.query('SELECT email FROM legacy_members WHERE claimed_user_id = ?', [userId]);
    if (already) throw refuse(409, `This member already has an old account (${already.email}) moved over`);

    const plan = await planApply(conn, user, legacy);
    // Staff may move an account the archive has only from the Members list: the shoe and the free month move now,
    // and the next import fills in its sponsor and team ("Old sponsors to fix" then places them).
    if (!plan.profileRead && !want.incomplete && !actor) {
      throw refuse(409, 'The archive does not have this old account\'s profile page yet, so its sponsor and team are unknown. Import a newer archive first, or move it anyway without them.');
    }
    const applied = { legacyEmail: legacy.email, tier: null, sponsor: null, downline: [], freeMembership: null, notes: [] };
    const reason = `Old AURA RUN account ${legacy.email}`;

    // The migration campaign: free membership for an old Silver or Gold account, starting now (or added to a
    // membership already running).
    if (plan.freeMembershipDays > 0) {
      const now = new Date();
      const base = user.membership_expires_at && new Date(user.membership_expires_at) > now ? new Date(user.membership_expires_at) : now;
      const until = new Date(base.getTime() + plan.freeMembershipDays * 86_400_000);
      await conn.query('UPDATE users SET membership_expires_at = ? WHERE id = ?', [until, userId]);
      applied.freeMembership = { days: plan.freeMembershipDays, until: until.toISOString() };
    }

    if (want.tier && plan.tier) {
      await conn.query('UPDATE users SET shoe_tier = ? WHERE id = ?', [plan.tier.to, userId]);
      applied.tier = plan.tier;
    }
    if (want.sponsor && plan.sponsor) {
      const moved = await moveSponsor(conn, { userId, toSponsorId: plan.sponsor.id, source: 'legacy', reason, actorId: actor?.id ?? null, legacyMemberId: legacy.id });
      if (moved) applied.sponsor = { username: plan.sponsor.username, oldEmail: plan.sponsor.oldEmail };
      else applied.notes.push('Sponsor not changed: it would have made a loop in the tree.');
    } else if (plan.sponsorNote) {
      applied.notes.push(plan.sponsorNote);
    }
    if (want.downline) {
      for (const c of plan.downline) {
        const moved = await moveSponsor(conn, { userId: c.id, toSponsorId: userId, source: 'legacy', reason: `Old AURA RUN sponsor ${legacy.email}`, actorId: actor?.id ?? null, legacyMemberId: legacy.id });
        if (moved) applied.downline.push({ username: c.username, oldEmail: c.oldEmail });
      }
    }

    await conn.query(
      'UPDATE legacy_members SET claimed_user_id = ?, claimed_at = UTC_TIMESTAMP(), claim_request_id = ? WHERE id = ?',
      [userId, requestId, legacy.id],
    );
    await conn.query('UPDATE users SET legacy = 1, legacy_prompted_at = COALESCE(legacy_prompted_at, UTC_TIMESTAMP()) WHERE id = ?', [userId]);
    if (requestId) {
      await conn.query(
        `UPDATE legacy_requests SET status = 'approved', legacy_member_id = ?, applied = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(),
                decision_note = ?, member_unread = 1, staff_unread = 0 WHERE id = ?`,
        [legacy.id, JSON.stringify(applied), actor?.id ?? null, short(note, 500), requestId],
      );
      await conn.query("INSERT INTO legacy_request_messages (request_id, author, body) VALUES (?, 'system', ?)", [requestId, describeApplied(applied)]);
    }
    await audit(conn, {
      actorId: actor?.id ?? userId, ip, action: 'legacy.apply',
      details: { userId, legacyId: legacy.id, legacyEmail: legacy.email, requestId, self: !actor, options: want, applied, note },
    });
    return { applied, legacy };
  });
  await notify(ctx, userId, 'Your AURA RUN progress is in ALLI APP', describeApplied(result.applied));
  return { applied: result.applied, legacyId: result.legacy.id };
}

function describeApplied(a) {
  const lines = [`Your old AURA RUN account (${a.legacyEmail}) has been moved to this account.`];
  if (a.freeMembership) {
    const until = new Date(a.freeMembership.until).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    lines.push(`Welcome back: ${a.freeMembership.days} days of free membership, active until ${until}.`);
  }
  if (a.tier) lines.push(`Shoe: ${a.tier.to[0].toUpperCase()}${a.tier.to.slice(1)}.`);
  if (a.sponsor) lines.push(`You are back under your old sponsor${a.sponsor.username ? ` @${a.sponsor.username}` : ''}.`);
  if (a.downline.length) lines.push(`${a.downline.length} member${a.downline.length === 1 ? '' : 's'} from your old team ${a.downline.length === 1 ? 'is' : 'are'} back in your team.`);
  lines.push('Your old AURA RUN balances and wallet do not move: use your ALLI APP wallet.');
  return lines.join('\n');
}

async function notify(ctx, userId, title, body) {
  if (!userId) return;
  try {
    await notifyMember(ctx.db, userId, { kind: 'legacy', title, body, link: '/account/legacy', cta: 'Open old AURA RUN account' });
  } catch (err) {
    ctx.log?.warn({ err: err.message }, 'legacy notice failed');
  }
}

// ── the member's side ─────────────────────────────────────────────────────────────────────────

async function requestView(db, r) {
  const [msgs] = await db.query('SELECT id, author, body, created_at FROM legacy_request_messages WHERE request_id = ? ORDER BY id', [r.id]);
  return {
    id: r.id, kind: r.kind, status: r.status, oldEmail: r.old_email, oldWallet: r.old_wallet, oldSponsor: r.old_sponsor,
    contact: r.contact, details: r.details, createdAt: r.created_at, updatedAt: r.updated_at, decisionNote: r.decision_note,
    unread: !!r.member_unread, applied: parseJson(r.applied),
    messages: msgs.map((m) => ({ id: m.id, author: m.author, body: m.body, createdAt: m.created_at })),
  };
}

/** Everything the app needs for the onboarding step and the account screen. */
export async function memberLegacyStatus(db, user) {
  const { config } = await currentSettings(db);
  const [[claimed]] = await db.query('SELECT * FROM legacy_members WHERE claimed_user_id = ?', [user.id]);
  const [[match]] = claimed ? [[null]] : await db.query('SELECT * FROM legacy_members WHERE email = ? AND claimed_user_id IS NULL', [user.email]);
  const [[req]] = await db.query('SELECT * FROM legacy_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1', [user.id]);
  return {
    prompt: !user.legacy_prompted_at && !STAFF_ROLES.includes(user.role) && !claimed,
    match: match ? {
      ...memberView(match),
      movesNow: selfMoves(config, match.verified, profileRead(match)),
      freeMembershipDays: freeMembershipDays(match, config),
    } : null,
    claimed: claimed ? { ...memberView(claimed), movedAt: claimed.claimed_at } : null,
    request: req ? await requestView(db, req) : null,
  };
}

/** Where the notice takes the member: the "Were you an AURA RUN member?" step itself. */
export const LEGACY_STEP_LINK = '/onboarding/legacy';

/**
 * The notice (bell and email) that leads a member to the "Were you an AURA RUN member?" step when it is not shown at
 * sign-up. A member whose email matches an old account still waiting to be moved is told it was found. Call it with the
 * transaction's connection.
 */
export async function notifyLegacyStep(conn, user) {
  const [[match]] = await conn.query('SELECT id FROM legacy_members WHERE email = ? AND claimed_user_id IS NULL', [user.email]);
  await notifyMember(conn, user.id, match
    ? {
      kind: 'legacy', link: LEGACY_STEP_LINK, cta: 'Move my old account',
      title: 'We found your AURA RUN account',
      body: 'An old AURA RUN account has the same email as your ALLI APP account. Open it to move your team and your shoe over to ALLI APP.',
    }
    : {
      kind: 'legacy', link: LEGACY_STEP_LINK, cta: 'Answer it',
      title: 'Were you an AURA RUN member?',
      body: 'If you had an account on the old AURA RUN site, you can move your team and your shoe over to ALLI APP. It takes a minute; if you are new to ALLI, just tell us so.',
    });
}

/**
 * Right after an account is created: with "Ask about the old AURA RUN account at sign-up" off, the step is not shown, so
 * the new member is sent the notice that opens it. Nothing happens when the setting is on (the app shows the step).
 */
export async function legacyNoticeAtSignup(conn, user) {
  const { config } = await currentSettings(conn);
  if (config.legacyStepAtSignup !== false || STAFF_ROLES.includes(user.role)) return false;
  await notifyLegacyStep(conn, user);
  return true;
}

// Members who never answered the step, are not staff or suspended, have no old account moved, and were not sent the
// notice yet (a notice already sent is the record, so no one gets it twice).
const UNANSWERED = `FROM users u
  WHERE u.legacy_prompted_at IS NULL AND u.legacy = 0 AND u.suspended_at IS NULL AND u.role NOT IN (?)
    AND NOT EXISTS (SELECT 1 FROM legacy_members lm WHERE lm.claimed_user_id = u.id)
    AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u.id AND n.kind = 'legacy' AND n.link = ?)`;

/** How many members the one-time send would reach, and how many of them have an old account found by email. */
export async function unansweredLegacyCount(db) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS members,
            SUM(EXISTS (SELECT 1 FROM legacy_members m WHERE m.email = u.email AND m.claimed_user_id IS NULL)) AS matches ${UNANSWERED}`,
    [STAFF_ROLES, LEGACY_STEP_LINK],
  );
  return { members: Number(r.members), matches: Number(r.matches ?? 0) };
}

/**
 * Staff, once: send the notice to every existing member who never answered the step. Members who answer it, or who were
 * already sent it, are left out, so pressing it again only reaches members who joined since. Sent in batches.
 */
export async function notifyUnansweredLegacy(ctx, actor, { ip = null } = {}) {
  let sent = 0;
  let matches = 0;
  for (;;) {
    const batch = await withTx(ctx.db, async (conn) => {
      const [users] = await conn.query(`SELECT u.id, u.email, u.role ${UNANSWERED} ORDER BY u.id LIMIT 200`, [STAFF_ROLES, LEGACY_STEP_LINK]);
      for (const u of users) {
        await notifyLegacyStep(conn, u);
      }
      const [[m]] = users.length
        ? await conn.query('SELECT COUNT(*) AS n FROM legacy_members WHERE claimed_user_id IS NULL AND email IN (?)', [users.map((u) => u.email)])
        : [[{ n: 0 }]];
      return { n: users.length, matches: Number(m.n) };
    });
    sent += batch.n;
    matches += batch.matches;
    if (batch.n < 200) break;
  }
  await audit(ctx.db, { actorId: actor?.id ?? null, ip, action: 'legacy.notify_unanswered', details: { sent, matches } });
  return { sent, matches };
}

export async function dismissLegacyPrompt(db, userId) {
  await db.query('UPDATE users SET legacy_prompted_at = COALESCE(legacy_prompted_at, UTC_TIMESTAMP()) WHERE id = ?', [userId]);
}

/**
 * The member confirms the old account with their own (verified) email is theirs. Moves it at once when allowed,
 * otherwise opens a request for staff. Returns the member's status.
 */
export async function claimByEmail(ctx, user, { ip = null } = {}) {
  const { config } = await currentSettings(ctx.db);
  const opened = await withTx(ctx.db, async (conn) => {
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.id]);
    const [[legacy]] = await conn.query('SELECT * FROM legacy_members WHERE email = ? AND claimed_user_id IS NULL FOR UPDATE', [user.email]);
    if (!legacy) throw refuse(404, 'There is no old AURA RUN account with your email to move');
    const [[open]] = await conn.query("SELECT id FROM legacy_requests WHERE user_id = ? AND status IN ('open','needs_info') FOR UPDATE", [user.id]);
    if (open) return { requestId: open.id, legacyId: legacy.id, verified: legacy.verified, profileRead: profileRead(legacy), existing: true };
    const [res] = await conn.query(
      "INSERT INTO legacy_requests (user_id, kind, old_email, legacy_member_id) VALUES (?, 'email_match', ?, ?)",
      [user.id, legacy.email, legacy.id],
    );
    await conn.query('UPDATE users SET legacy_prompted_at = COALESCE(legacy_prompted_at, UTC_TIMESTAMP()) WHERE id = ?', [user.id]);
    return { requestId: res.insertId, legacyId: legacy.id, verified: legacy.verified, profileRead: profileRead(legacy), existing: false };
  });
  // Moves at once only when the archive knows the account's sponsor and team; otherwise staff move it later.
  if (selfMoves(config, opened.verified, opened.profileRead)) {
    await applyLegacy(ctx, null, { userId: user.id, legacyId: opened.legacyId, requestId: opened.requestId, note: 'Moved by the member: same email', ip });
  } else if (!opened.existing) {
    await ctx.db.query(
      "INSERT INTO legacy_request_messages (request_id, author, body) VALUES (?, 'system', ?)",
      [opened.requestId, 'Thank you. Our team will check your old account and move it over. We will write here and to your email.'],
    );
    await audit(ctx.db, { actorId: user.id, ip, action: 'legacy.request', details: { requestId: opened.requestId, kind: 'email_match' } });
  }
  const [[fresh]] = await ctx.db.query('SELECT * FROM users WHERE id = ?', [user.id]);
  return memberLegacyStatus(ctx.db, fresh);
}

const field = (v, max, label) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new ValidationError(`${label} must be at most ${max} characters`);
  return s || null;
};

/** A member asks staff to find and move their old account (usually: they used another email on the old site). */
export async function createLegacyRequest(ctx, user, body, { ip = null } = {}) {
  const oldEmail = field(body?.oldEmail, 254, 'The old email');
  const oldWallet = field(body?.oldWallet, 64, 'The old wallet');
  const oldSponsor = field(body?.oldSponsor, 254, 'The sponsor');
  const contact = field(body?.contact, 200, 'The contact');
  const details = field(body?.details, 2000, 'The details');
  if (!oldEmail && !oldWallet) throw new ValidationError('Give the email you used on AURA RUN, or your old wallet address');
  if (oldEmail && !/^[^\s@]+@[^\s@]+$/.test(oldEmail)) throw new ValidationError('That old email does not look like an email address');
  if (oldWallet && !isAddress(oldWallet)) throw new ValidationError('That is not a wallet address (0x… 42 characters)');
  if (!contact) throw new ValidationError('Give a phone number or LINE ID so our team can reach you');

  const id = await withTx(ctx.db, async (conn) => {
    await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [user.id]);
    const [[claimed]] = await conn.query('SELECT email FROM legacy_members WHERE claimed_user_id = ?', [user.id]);
    if (claimed) throw refuse(409, 'Your old AURA RUN account has already been moved to this account');
    const [[open]] = await conn.query("SELECT id FROM legacy_requests WHERE user_id = ? AND status IN ('open','needs_info')", [user.id]);
    if (open) throw refuse(409, 'You already have a request open. Add to it below.');
    const [res] = await conn.query(
      `INSERT INTO legacy_requests (user_id, kind, old_email, old_wallet, old_sponsor, contact, details)
       VALUES (?, 'manual', ?, ?, ?, ?, ?)`,
      [user.id, oldEmail?.toLowerCase() ?? null, oldWallet, oldSponsor?.toLowerCase() ?? null, contact, details],
    );
    await conn.query(
      "INSERT INTO legacy_request_messages (request_id, author, body) VALUES (?, 'system', ?)",
      [res.insertId, 'Thank you. Our team will look for your old account and may ask you a few questions here to confirm it is yours. We will also email you.'],
    );
    await conn.query('UPDATE users SET legacy_prompted_at = COALESCE(legacy_prompted_at, UTC_TIMESTAMP()) WHERE id = ?', [user.id]);
    return res.insertId;
  });
  await audit(ctx.db, { actorId: user.id, ip, action: 'legacy.request', details: { requestId: id, kind: 'manual' } });
  const [[fresh]] = await ctx.db.query('SELECT * FROM users WHERE id = ?', [user.id]);
  return memberLegacyStatus(ctx.db, fresh);
}

/** The member answers in their request's conversation. A request waiting for them goes back to staff. */
export async function memberLegacyMessage(ctx, user, requestId, body) {
  const text = field(body, 2000, 'The message');
  if (!text) throw new ValidationError('Write a message');
  await withTx(ctx.db, async (conn) => {
    const [[r]] = await conn.query('SELECT id, status FROM legacy_requests WHERE id = ? AND user_id = ? FOR UPDATE', [requestId, user.id]);
    if (!r) throw refuse(404, 'Request not found');
    if (!['open', 'needs_info'].includes(r.status)) throw new ValidationError('This request is closed. Start a new one if you need to.');
    await conn.query("INSERT INTO legacy_request_messages (request_id, author, body) VALUES (?, 'member', ?)", [r.id, text]);
    await conn.query("UPDATE legacy_requests SET status = 'open', staff_unread = 1, member_unread = 0 WHERE id = ?", [r.id]);
  });
  return memberLegacyStatus(ctx.db, user);
}

export async function markLegacyRead(db, userId) {
  await db.query('UPDATE legacy_requests SET member_unread = 0 WHERE user_id = ?', [userId]);
}

// ── the back office ───────────────────────────────────────────────────────────────────────────

const like = (s) => `%${String(s).replace(/[%_\\]/g, '\\$&')}%`;
const PAGE = 50;

export async function legacyOverview(db) {
  const [[a]] = await db.query(
    `SELECT COUNT(*) AS members, SUM(claimed_user_id IS NOT NULL) AS claimed, COALESCE(SUM(alli_balance),0) AS alli,
            COALESCE(SUM(usdt_balance),0) AS usdt FROM legacy_members`,
  );
  const [[c]] = await db.query('SELECT COUNT(*) AS commissions FROM legacy_commissions');
  const [[r]] = await db.query(
    `SELECT SUM(status = 'open') AS open, SUM(status = 'needs_info') AS needsInfo, SUM(status IN ('open','needs_info') AND staff_unread = 1) AS unread
       FROM legacy_requests`,
  );
  const [imports] = await db.query(
    'SELECT i.id, i.file_name, i.source, i.captured_at, i.counts, i.created_at, u.email AS created_by FROM legacy_imports i LEFT JOIN users u ON u.id = i.created_by ORDER BY i.id DESC LIMIT 10',
  );
  return {
    archive: { members: Number(a.members), claimed: Number(a.claimed ?? 0), alli: num(a.alli), usdt: num(a.usdt), commissions: Number(c.commissions) },
    requests: { open: Number(r.open ?? 0), needsInfo: Number(r.needsInfo ?? 0), unread: Number(r.unread ?? 0) },
    imports: imports.map((i) => ({ ...i, counts: parseJson(i.counts) })),
  };
}

const ARCHIVE_SORTS = {
  email: 'l.email', tier: 'l.tier', alli: 'l.alli_balance', usdt: 'l.usdt_balance', referral: 'l.referral_earned',
  sponsor: 'l.sponsor_email', team: 'l.direct_referrals', joined: 'l.registered_at', moved: 'u.email',
};

export async function searchArchive(db, { q = '', claimed = '', sort = '', page = 1 } = {}) {
  const where = ['1=1'];
  const args = [];
  const s = String(q).trim();
  if (s) {
    where.push('(l.email LIKE ? OR l.wallet LIKE ? OR l.sponsor_email LIKE ? OR l.aura_id = ?)');
    args.push(like(s), like(s), like(s), s);
  }
  if (claimed === 'yes') where.push('l.claimed_user_id IS NOT NULL');
  if (claimed === 'no') where.push('l.claimed_user_id IS NULL');
  const p = Math.max(1, Number.parseInt(page, 10) || 1);
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM legacy_members l WHERE ${where.join(' AND ')}`, args);
  const [rows] = await db.query(
    `SELECT l.*, u.email AS claimed_email FROM legacy_members l LEFT JOIN users u ON u.id = l.claimed_user_id
      WHERE ${where.join(' AND ')} ORDER BY ${orderBy(sort, ARCHIVE_SORTS, { id: 'l.id', fallback: 'l.alli_balance IS NULL, l.alli_balance DESC, l.id' })} LIMIT ? OFFSET ?`,
    [...args, PAGE, (p - 1) * PAGE],
  );
  return { rows: rows.map(staffView), total: Number(total), page: p, pageSize: PAGE };
}

export async function archiveMember(db, id) {
  const [[l]] = await db.query('SELECT l.*, u.email AS claimed_email FROM legacy_members l LEFT JOIN users u ON u.id = l.claimed_user_id WHERE l.id = ?', [id]);
  if (!l) throw refuse(404, 'Not in the archive');
  const [earned] = await db.query('SELECT at, source_email, generation, percent, amount, status FROM legacy_commissions WHERE beneficiary_email = ? ORDER BY at DESC LIMIT 500', [l.email]);
  const [paid] = await db.query('SELECT at, beneficiary_email, generation, percent, amount, status FROM legacy_commissions WHERE source_email = ? ORDER BY at DESC LIMIT 100', [l.email]);
  const [team] = await db.query('SELECT id, email, tier, alli_balance, claimed_user_id FROM legacy_members WHERE sponsor_email = ? ORDER BY id', [l.email]);
  return {
    member: staffView(l),
    profile: parseJson(l.profile),
    commissionsEarned: earned,
    commissionsFromThem: paid,
    team: team.map((t) => ({ id: t.id, email: t.email, tier: t.tier, alli: num(t.alli_balance), moved: !!t.claimed_user_id })),
  };
}

const REQUEST_SORTS = { received: 'r.created_at', member: 'u.email', type: 'r.kind', status: 'r.status', updated: 'r.updated_at' };

export async function listRequests(db, { status = 'active', q = '', sort = '', page = 1 } = {}) {
  const where = [];
  const args = [];
  if (status === 'active') where.push("r.status IN ('open','needs_info')");
  else if (['open', 'needs_info', 'approved', 'rejected'].includes(status)) { where.push('r.status = ?'); args.push(status); }
  const s = String(q).trim();
  if (s) { where.push('(u.email LIKE ? OR u.username LIKE ? OR r.old_email LIKE ? OR r.old_wallet LIKE ? OR r.contact LIKE ?)'); args.push(like(s), like(s), like(s), like(s), like(s)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const p = Math.max(1, Number.parseInt(page, 10) || 1);
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM legacy_requests r JOIN users u ON u.id = r.user_id ${w}`, args);
  const [rows] = await db.query(
    `SELECT r.id, r.kind, r.status, r.old_email, r.old_wallet, r.contact, r.staff_unread, r.created_at, r.updated_at,
            u.id AS user_id, u.email, u.username, l.email AS legacy_email
       FROM legacy_requests r JOIN users u ON u.id = r.user_id LEFT JOIN legacy_members l ON l.id = r.legacy_member_id
       ${w} ORDER BY ${orderBy(sort, REQUEST_SORTS, { id: 'r.id', fallback: 'r.staff_unread DESC, r.updated_at DESC' })} LIMIT ? OFFSET ?`,
    [...args, PAGE, (p - 1) * PAGE],
  );
  // Open requests carry their match, so staff can approve from the list. The full row is read for the match.
  for (const row of rows) {
    if (!['open', 'needs_info'].includes(row.status)) continue;
    const [[r]] = await db.query('SELECT * FROM legacy_requests WHERE id = ?', [row.id]);
    row.match = await matchView(db, r, { id: row.user_id, email: row.email });
  }
  return { rows, total: Number(total), page: p, pageSize: PAGE };
}

/** One request with the member, the conversation, and the old accounts that might be theirs. */
export async function getRequest(db, id) {
  const [[r]] = await db.query('SELECT * FROM legacy_requests WHERE id = ?', [id]);
  if (!r) throw refuse(404, 'Request not found');
  await db.query('UPDATE legacy_requests SET staff_unread = 0 WHERE id = ?', [id]);
  const [[u]] = await db.query(
    `SELECT u.id, u.email, u.username, u.created_at, u.shoe_tier, u.alli_balance, u.sponsor_source, s.username AS sponsor, s.email AS sponsor_email, b.available AS balance
       FROM users u LEFT JOIN users s ON s.id = u.sponsor_id LEFT JOIN balances b ON b.user_id = u.id WHERE u.id = ?`, [r.user_id],
  );
  const [msgs] = await db.query(
    `SELECT m.id, m.author, m.body, m.created_at, COALESCE(s.display_name, s.email) AS staff
       FROM legacy_request_messages m LEFT JOIN users s ON s.id = m.staff_id WHERE m.request_id = ? ORDER BY m.id`, [id],
  );
  // Candidates: by the old email, the old wallet, the member's new email, and the sponsor they named.
  const keys = [r.old_email, u.email].filter(Boolean);
  const [cands] = await db.query(
    `SELECT l.*, u2.email AS claimed_email FROM legacy_members l LEFT JOIN users u2 ON u2.id = l.claimed_user_id
      WHERE l.id = ? OR l.email IN (?) OR (? IS NOT NULL AND l.wallet = ?) OR (? IS NOT NULL AND l.sponsor_email = ?)
      ORDER BY (l.email IN (?)) DESC, l.alli_balance DESC LIMIT 30`,
    [r.legacy_member_id ?? 0, keys.length ? keys : [''], r.old_wallet, r.old_wallet, r.old_sponsor, r.old_sponsor, keys.length ? keys : ['']],
  );
  return {
    request: { ...r, applied: parseJson(r.applied) },
    match: ['open', 'needs_info'].includes(r.status) ? await matchView(db, r, u) : null,
    member: { ...u, alli_balance: num(u.alli_balance), balance: num(u.balance) },
    messages: msgs,
    candidates: cands.map(staffView),
  };
}

// ── one-click approval ───────────────────────────────────────────────────────────────────────

const lc = (v) => (v ? String(v).trim().toLowerCase() : null);

/**
 * The old account a request most likely is, and how sure: { legacy, confidence, reason } or null.
 *   certain  the old account has the member's own (proved) email; or the old email they typed is in the archive and
 *            the old wallet or the old sponsor they gave matches it too
 *   likely   only the typed old email matches, or only the old wallet (one account)
 * Accounts already moved are never offered.
 */
export async function matchFor(conn, r, member) {
  const [[byId]] = r.legacy_member_id
    ? await conn.query('SELECT * FROM legacy_members WHERE id = ? AND claimed_user_id IS NULL', [r.legacy_member_id])
    : [[null]];
  if (byId && lc(byId.email) === lc(member.email)) return { legacy: byId, confidence: 'certain', reason: 'same email as the old account' };
  const [[own]] = await conn.query('SELECT * FROM legacy_members WHERE email = ? AND claimed_user_id IS NULL', [member.email]);
  if (own) return { legacy: own, confidence: 'certain', reason: 'same email as the old account' };
  const wallet = lc(r.old_wallet);
  const sponsor = lc(r.old_sponsor);
  const typed = lc(r.old_email);
  if (typed) {
    const [[l]] = await conn.query('SELECT * FROM legacy_members WHERE email = ? AND claimed_user_id IS NULL', [typed]);
    if (l) {
      if (wallet && lc(l.wallet) === wallet) return { legacy: l, confidence: 'certain', reason: 'old email and old wallet match' };
      if (sponsor && lc(l.sponsor_email) === sponsor) return { legacy: l, confidence: 'certain', reason: 'old email and old sponsor match' };
      return { legacy: l, confidence: 'likely', reason: 'old email matches' };
    }
  }
  if (wallet) {
    const [ls] = await conn.query('SELECT * FROM legacy_members WHERE LOWER(wallet) = ? AND claimed_user_id IS NULL LIMIT 2', [wallet]);
    if (ls.length === 1) return { legacy: ls[0], confidence: 'likely', reason: 'old wallet matches' };
  }
  return null;
}

/** "Silver shoe · under @alli4289 · 3 team members back · 30 days free": what moving would do, in one line. */
function planSummary(plan) {
  const parts = [];
  if (plan.tier) parts.push(`${plan.tier.to[0].toUpperCase()}${plan.tier.to.slice(1)} shoe`);
  if (plan.sponsor) parts.push(`under @${plan.sponsor.username || plan.sponsor.email}`);
  if (plan.downline.length) parts.push(`${plan.downline.length} team member${plan.downline.length === 1 ? '' : 's'} back`);
  if (plan.freeMembershipDays) parts.push(`${plan.freeMembershipDays} days free`);
  if (!plan.profileRead) parts.push('sponsor and team after the next import');
  return parts.join(' · ') || 'Old account recorded; nothing else changes';
}

/** The match for one open request, for the list: { legacyId, oldEmail, tier, confidence, reason, summary } or null. */
async function matchView(conn, r, member) {
  const m = await matchFor(conn, r, member);
  if (!m) return null;
  const [[user]] = await conn.query('SELECT * FROM users WHERE id = ?', [member.id]);
  const plan = await planApply(conn, user, m.legacy);
  return { legacyId: m.legacy.id, oldEmail: m.legacy.email, tier: m.legacy.tier, confidence: m.confidence, reason: m.reason, summary: planSummary(plan), old: staffView(m.legacy) };
}

/**
 * Approves a request in one step: moves its matched old account (or `legacyId`, which must be the match staff were
 * shown) with everything on, and writes the note from the match. A request with no match is refused.
 */
export async function approveRequest(ctx, actor, id, { legacyId = null, ip = null } = {}) {
  const [[r]] = await ctx.db.query('SELECT * FROM legacy_requests WHERE id = ?', [id]);
  if (!r) throw refuse(404, 'Request not found');
  if (!['open', 'needs_info'].includes(r.status)) throw refuse(409, 'That request is already closed');
  const [[member]] = await ctx.db.query('SELECT id, email FROM users WHERE id = ?', [r.user_id]);
  const m = await matchFor(ctx.db, r, member);
  if (!m) throw refuse(409, 'No old account matches this request. Ask the member for details, or find it in the archive.');
  if (legacyId !== null && Number(legacyId) !== Number(m.legacy.id)) throw refuse(409, 'The match changed. Reload the request.');
  const note = `Approved by ${actor?.email ?? 'staff'}: ${m.reason}`;
  const done = await applyLegacy(ctx, actor, { userId: r.user_id, legacyId: m.legacy.id, requestId: r.id, note, ip });
  return { ...done, confidence: m.confidence, reason: m.reason };
}

/** Every open request whose match is certain. `dryRun` only counts them. Returns { count, moved, failed: [{ id, error }] }. */
export async function approveCertain(ctx, actor, { dryRun = false, ip = null } = {}) {
  const [open] = await ctx.db.query(
    "SELECT r.*, u.email AS member_email FROM legacy_requests r JOIN users u ON u.id = r.user_id WHERE r.status IN ('open','needs_info') ORDER BY r.id",
  );
  const ids = [];
  for (const r of open) {
    const m = await matchFor(ctx.db, r, { id: r.user_id, email: r.member_email });
    if (m?.confidence === 'certain') ids.push(r.id);
  }
  if (dryRun) return { count: ids.length, moved: 0, failed: [] };
  let moved = 0;
  const failed = [];
  for (const id of ids) {
    try {
      await approveRequest(ctx, actor, id, { ip });
      moved += 1;
    } catch (err) {
      failed.push({ id, error: err.message });
    }
  }
  return { count: ids.length, moved, failed };
}

/** The ready-made "send us your details" message for a request no old account matches. */
export const ASK_DETAILS = 'We could not find your old AURA RUN account yet. Please reply with your old email, your old wallet address, who invited you, and the date you joined. A screenshot of your old AURA RUN profile helps most. You can also send it to us on LINE.';

/** Staff write to the member (a question, or the information they need). `needsInfo` waits for the member's answer. */
export async function staffLegacyMessage(ctx, actor, id, { body, needsInfo = true, ip = null }) {
  const text = field(body, 2000, 'The message');
  if (!text) throw new ValidationError('Write a message');
  const memberId = await withTx(ctx.db, async (conn) => {
    const [[r]] = await conn.query('SELECT r.id, r.status, r.user_id FROM legacy_requests r WHERE r.id = ? FOR UPDATE', [id]);
    if (!r) throw refuse(404, 'Request not found');
    if (!['open', 'needs_info'].includes(r.status)) throw new ValidationError('This request is closed');
    await conn.query("INSERT INTO legacy_request_messages (request_id, author, staff_id, body) VALUES (?, 'staff', ?, ?)", [id, actor.id, text]);
    await conn.query('UPDATE legacy_requests SET status = ?, member_unread = 1, staff_unread = 0 WHERE id = ?', [needsInfo ? 'needs_info' : 'open', id]);
    return r.user_id;
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'legacy.message', details: { requestId: id, needsInfo } });
  await notify(ctx, memberId, 'About your old AURA RUN account',
    `Our team wrote about your old AURA RUN account:\n\n${text}\n\nTo answer, open Account → Old AURA RUN account.`);
  return { ok: true };
}

export async function rejectRequest(ctx, actor, id, { reason, ip = null }) {
  const text = field(reason, 500, 'The reason');
  if (!text) throw new ValidationError('Give the reason the member will see');
  const memberId = await withTx(ctx.db, async (conn) => {
    const [[r]] = await conn.query('SELECT r.id, r.status, r.user_id FROM legacy_requests r WHERE r.id = ? FOR UPDATE', [id]);
    if (!r) throw refuse(404, 'Request not found');
    if (!['open', 'needs_info'].includes(r.status)) throw new ValidationError('This request is already closed');
    await conn.query(
      "UPDATE legacy_requests SET status = 'rejected', decided_by = ?, decided_at = UTC_TIMESTAMP(), decision_note = ?, member_unread = 1, staff_unread = 0 WHERE id = ?",
      [actor.id, text, id],
    );
    await conn.query("INSERT INTO legacy_request_messages (request_id, author, staff_id, body) VALUES (?, 'staff', ?, ?)", [id, actor.id, `We could not move an old account to yours: ${text}`]);
    return r.user_id;
  });
  await audit(ctx.db, { actorId: actor.id, ip, action: 'legacy.reject', details: { requestId: id, reason: text } });
  await notify(ctx, memberId, 'About your old AURA RUN account', `We could not move an old AURA RUN account to yours:\n\n${text}\n\nYou can start a new request in Account → Old AURA RUN account.`);
  return { ok: true };
}

/** The plan for a request and an archive record, for the confirm dialog. */
export async function previewApply(db, { userId, legacyId }) {
  const [[user]] = await db.query('SELECT * FROM users WHERE id = ?', [userId]);
  if (!user) throw refuse(404, 'Member not found');
  const [[legacy]] = await db.query('SELECT * FROM legacy_members WHERE id = ?', [legacyId]);
  if (!legacy) throw refuse(404, 'Not in the archive');
  const [[already]] = await db.query('SELECT email FROM legacy_members WHERE claimed_user_id = ?', [userId]);
  return {
    member: { id: user.id, email: user.email, username: user.username },
    legacy: staffView(legacy),
    blocked: legacy.claimed_user_id ? 'This old account was already moved' : already ? `This member already has ${already.email} moved over` : null,
    plan: await planApply(db, user, legacy),
  };
}

// ── repairing old sponsors ───────────────────────────────────────────────────────────────────

/**
 * Members who are not under their old AURA RUN sponsor although that sponsor is on ALLI APP now, and why.
 *
 * Moves only relink at the moment an old account is moved, so a member can be left under the default sponsor when the
 * order was unlucky: their upline signed up but never moved their own old account, the upline's move waited for staff,
 * or an earlier move pulled them in from another member's referral list (the old panel's two records disagreed).
 * This looks at every member the archive knows (the old account moved to them, or not moved yet but with the same
 * email) whose old account names a sponsor, and compares with the tree today. Read-only.
 * Returns { fix: [...], skipped: [...] }, each { userId, username, email, oldEmail, now, oldSponsor: { id, username, oldEmail } }
 * and, for skipped, `why`.
 */
export async function findSponsorRepairs(conn) {
  const defaultId = (await defaultSponsorUser(conn))?.id ?? null;
  const [rows] = await conn.query(
    `SELECT l.email AS old_email, l.sponsor_email, u.id, u.username, u.email, u.role, u.sponsor_id, u.sponsor_source, s.username AS now
       FROM legacy_members l JOIN users u ON u.id = l.claimed_user_id LEFT JOIN users s ON s.id = u.sponsor_id
      WHERE l.sponsor_email IS NOT NULL
     UNION ALL
     SELECT l.email, l.sponsor_email, u.id, u.username, u.email, u.role, u.sponsor_id, u.sponsor_source, s.username
       FROM legacy_members l JOIN users u ON u.email = l.email LEFT JOIN users s ON s.id = u.sponsor_id
      WHERE l.claimed_user_id IS NULL AND l.sponsor_email IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_members c WHERE c.claimed_user_id = u.id)
      ORDER BY id`,
  );
  const fix = [];
  const skipped = [];
  for (const r of rows) {
    const s = await newAccountFor(conn, r.sponsor_email);
    if (!s || Number(s.id) === Number(r.sponsor_id) || Number(s.id) === Number(r.id)) continue; // not here yet, or right already
    const item = {
      userId: r.id, username: r.username, email: r.email, oldEmail: r.old_email, now: r.now ?? null,
      nowSource: r.sponsor_id ? r.sponsor_source : null,
      oldSponsor: { id: s.id, username: s.username, oldEmail: r.sponsor_email },
    };
    if (!movable(r, defaultId)) skipped.push({ ...item, why: notMovableWhy(r) });
    else fix.push(item);
  }
  return { fix, skipped };
}

/**
 * Puts every member `findSponsorRepairs` lists under their old AURA RUN sponsor. `dryRun` only lists them. One
 * transaction; each change is a `sponsor_changes` row and the whole run one audit entry. A change that would make a
 * loop is skipped. Commission already paid stays where it was paid. Returns { fix, skipped, moved, loops }.
 */
export async function repairOldSponsors(ctx, actor, { dryRun = false, ip = null } = {}) {
  if (dryRun) return { ...(await findSponsorRepairs(ctx.db)), moved: 0, loops: [] };
  return withTx(ctx.db, async (conn) => {
    const { fix, skipped } = await findSponsorRepairs(conn);
    const moved = [];
    const loops = [];
    for (const f of fix) {
      const ok = await moveSponsor(conn, {
        userId: f.userId, toSponsorId: f.oldSponsor.id, source: 'legacy',
        reason: `Old AURA RUN sponsor ${f.oldSponsor.oldEmail} (repair)`, actorId: actor?.id ?? null,
      });
      (ok ? moved : loops).push(f);
    }
    await audit(conn, {
      actorId: actor?.id ?? null, ip, action: 'legacy.repair_sponsors',
      details: { moved: moved.map((f) => ({ userId: f.userId, to: f.oldSponsor.id, from: f.now })), loops: loops.map((f) => f.userId), skipped: skipped.length },
    });
    return { fix, skipped, moved: moved.length, loops };
  });
}

// ── the old team, for the member's downline screen ────────────────────────────────────────────

const OLD_TEAM_LIMIT = 1000;

/**
 * The member's old AURA RUN team that is not in their ALLI APP team yet: stand-ins for the downline screen, so a member
 * sees their whole old team from the day they move their old account. Only for a member whose old account was moved
 * (`claimed_user_id`): that is who proved it is theirs.
 *
 * Walks the archive's old sponsor tree from the member's old email, `depth` generations down. Each old member is found
 * as a new account (the one their old account moved to, or the same email). One already in the member's real team
 * (`realKeyById`: user id → key in the downline answer) is not repeated; the walk goes on below them.
 * Returns [{ key, parent, label, generation, status, active }]:
 *   key      "o1"…, only meaningful in this answer; parent: a real member's key, a stand-in's key, or null (under you)
 *   label    their ALLI APP username, or the old email masked ("s***@gmail.com")
 *   status   'not_joined'  not on ALLI APP yet
 *            'joined'      on ALLI APP, old account not moved yet, so not placed in this team yet
 *            'other_team'  on ALLI APP and moved, but in another team (they joined with someone else's invite link)
 *   active   has an active membership (false when not joined)
 */
export async function oldTeam(db, userId, realKeyById, depth) {
  const [[mine]] = await db.query('SELECT email FROM legacy_members WHERE claimed_user_id = ?', [userId]);
  if (!mine) return [];
  const out = [];
  const seen = new Set([mine.email.toLowerCase()]);
  let frontier = new Map([[mine.email.toLowerCase(), null]]); // old email → key of that member in this answer
  for (let generation = 1; generation <= depth && frontier.size && out.length < OLD_TEAM_LIMIT; generation += 1) {
    const parents = [...frontier.keys()];
    // Children by the child's own "Referred by", and by the parent's own list of direct referrals.
    const [byChild] = await db.query('SELECT email, sponsor_email FROM legacy_members WHERE sponsor_email IN (?)', [parents]);
    const [parentRows] = await db.query('SELECT email, profile FROM legacy_members WHERE email IN (?)', [parents]);
    const pairs = new Map(); // child email → parent email
    for (const r of byChild) pairs.set(r.email.toLowerCase(), r.sponsor_email.toLowerCase());
    for (const p of parentRows) {
      for (const r of parseJson(p.profile)?.directReferrals ?? []) {
        const e = String(r?.email ?? '').toLowerCase();
        if (e && !pairs.has(e)) pairs.set(e, p.email.toLowerCase());
      }
    }
    for (const e of [...pairs.keys()]) if (seen.has(e)) pairs.delete(e);
    if (!pairs.size) break;
    const emails = [...pairs.keys()];
    const [rows] = await db.query('SELECT email, claimed_user_id FROM legacy_members WHERE email IN (?)', [emails]);
    const claimedBy = new Map(rows.filter((r) => r.claimed_user_id).map((r) => [r.email.toLowerCase(), Number(r.claimed_user_id)]));
    const ids = [...new Set(claimedBy.values())];
    const [users] = await db.query(
      `SELECT id, username, email, membership_expires_at FROM users WHERE email IN (?)${ids.length ? ' OR id IN (?)' : ''}`,
      ids.length ? [emails, ids] : [emails],
    );
    const byId = new Map(users.map((u) => [Number(u.id), u]));
    const byEmail = new Map(users.map((u) => [String(u.email).toLowerCase(), u]));
    const now = new Date();
    const next = new Map();
    for (const [email, parentEmail] of pairs) {
      seen.add(email);
      const parent = frontier.get(parentEmail) ?? null;
      const user = (claimedBy.has(email) ? byId.get(claimedBy.get(email)) : null) ?? byEmail.get(email) ?? null;
      if (user && realKeyById.has(Number(user.id))) {
        next.set(email, realKeyById.get(Number(user.id))); // already in the real team: shown there
        continue;
      }
      if (Number(user?.id) === Number(userId) || out.length >= OLD_TEAM_LIMIT) continue;
      const key = `o${out.length + 1}`;
      out.push({
        key,
        parent,
        label: user?.username ?? maskEmail(email),
        generation,
        status: !user ? 'not_joined' : claimedBy.has(email) ? 'other_team' : 'joined',
        active: !!user?.membership_expires_at && new Date(user.membership_expires_at) > now,
      });
      next.set(email, key);
    }
    frontier = next;
  }
  return out;
}

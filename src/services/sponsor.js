import { withTx } from '../db.js';
import { audit } from './audit.js';
import { currentSettings, ValidationError } from './settings.js';
import { findUserByUsername, findUserByEmail, normaliseEmail } from './users.js';

/**
 * Who sponsors whom, after sign-up.
 *
 * At sign-up the sponsor comes from the invite link. A sign-up without one (or with a link to a username that does not
 * exist) is placed under the default sponsor (`defaultSponsor`, a username, set in Settings), unless invite-only
 * sign-up is on, which still refuses it. After sign-up a sponsor changes only in two ways, each recorded in
 * `sponsor_changes` and the audit log:
 *   - `placeUnsponsored`: members who have no sponsor are placed under the default sponsor (staff, once, after it is set);
 *   - `relink` (from moving an old AURA RUN account over): a member placed under the default sponsor, or under nobody,
 *     goes back under their old AURA RUN sponsor. A sponsor chosen with an invite link is never replaced;
 *   - `changeSponsor`: staff move one member by hand (`npm run set-sponsor`). Never replaced by the two above.
 * Commission already paid stays where it was paid; only later purchases follow the new sponsor.
 */

/** The default sponsor's account, or null when none is set (or the username no longer exists, or is suspended). */
export async function defaultSponsorUser(conn, config = null) {
  const cfg = config ?? (await currentSettings(conn)).config;
  if (!cfg.defaultSponsor) return null;
  const u = await findUserByUsername(conn, cfg.defaultSponsor);
  return u && !u.suspended_at ? u : null;
}

/**
 * The sponsor for a new account: { sponsor, source } with source 'invite' or 'default', or { sponsor: null }.
 * `needsReferral` is true when invite-only sign-up is on and there is no valid invite.
 */
export async function sponsorForSignup(conn, ref) {
  const invited = ref ? await findUserByUsername(conn, String(ref)) : null;
  if (invited) return { sponsor: invited, source: 'invite' };
  const { config } = await currentSettings(conn);
  if (config.referralRequired) return { sponsor: null, needsReferral: true };
  const fallback = await defaultSponsorUser(conn, config);
  return fallback ? { sponsor: fallback, source: 'default' } : { sponsor: null };
}

/** True when `candidateId` is `userId` or anywhere below them, so making them `userId`'s sponsor would make a loop. */
export async function wouldLoop(conn, userId, candidateId) {
  let at = candidateId;
  for (let hops = 0; at && hops < 10_000; hops += 1) {
    if (Number(at) === Number(userId)) return true;
    const [[row]] = await conn.query('SELECT sponsor_id FROM users WHERE id = ?', [at]);
    at = row?.sponsor_id ?? null;
  }
  return false;
}

/**
 * Moves one member under a new sponsor, inside the caller's transaction, and records it. Returns true when it moved.
 * Refuses (returns false) a loop, a sponsor that is the member themselves, and a member already under that sponsor.
 */
export async function moveSponsor(conn, { userId, toSponsorId, source, reason = null, actorId = null, legacyMemberId = null }) {
  const [[u]] = await conn.query('SELECT id, sponsor_id FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!u || Number(u.sponsor_id) === Number(toSponsorId) || Number(userId) === Number(toSponsorId)) return false;
  if (await wouldLoop(conn, userId, toSponsorId)) return false;
  await conn.query('UPDATE users SET sponsor_id = ?, sponsor_source = ? WHERE id = ?', [toSponsorId, source, userId]);
  await conn.query(
    `INSERT INTO sponsor_changes (user_id, from_sponsor_id, to_sponsor_id, source, reason, actor_id, legacy_member_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [userId, u.sponsor_id, toSponsorId, source, reason, actorId, legacyMemberId],
  );
  return true;
}

/** Members (not staff) with no sponsor, other than the default sponsor themselves. */
async function unsponsoredIds(conn, sponsorId) {
  const [rows] = await conn.query(
    "SELECT id FROM users WHERE sponsor_id IS NULL AND role = 'user' AND id <> ? ORDER BY id",
    [sponsorId],
  );
  return rows.map((r) => r.id);
}

/** For the back office: the default sponsor, and how many members have no sponsor. */
export async function sponsorOverview(db) {
  const { config } = await currentSettings(db);
  const sponsor = await defaultSponsorUser(db, config);
  const [[{ n }]] = await db.query(
    "SELECT COUNT(*) AS n FROM users WHERE sponsor_id IS NULL AND role = 'user' AND id <> ?",
    [sponsor?.id ?? 0],
  );
  const [[{ placed }]] = await db.query("SELECT COUNT(*) AS placed FROM users WHERE sponsor_source = 'default'");
  return {
    defaultSponsor: config.defaultSponsor || null,
    sponsorFound: !!sponsor,
    sponsorEmail: sponsor?.email ?? null,
    unsponsored: Number(n),
    placedUnderDefault: Number(placed),
  };
}

/**
 * Places every member who has no sponsor under the default sponsor. `dryRun` only counts them. All or nothing.
 * Returns { sponsor, count, moved }.
 */
export async function placeUnsponsored(ctx, actor, { dryRun = false, ip = null, reason = null } = {}) {
  return withTx(ctx.db, async (conn) => {
    const sponsor = await defaultSponsorUser(conn);
    if (!sponsor) throw new ValidationError('Set the default sponsor in Settings first (a username that exists)');
    const ids = await unsponsoredIds(conn, sponsor.id);
    if (dryRun) return { sponsor: sponsor.username, count: ids.length, moved: 0 };
    let moved = 0;
    for (const id of ids) {
      if (await moveSponsor(conn, { userId: id, toSponsorId: sponsor.id, source: 'default', reason: reason ?? 'No sponsor: placed under the default sponsor', actorId: actor?.id ?? null })) moved += 1;
    }
    await audit(conn, { actorId: actor?.id ?? null, ip, action: 'members.place_under_default_sponsor', details: { sponsor: sponsor.username, sponsorId: sponsor.id, count: ids.length, moved } });
    return { sponsor: sponsor.username, count: ids.length, moved };
  });
}

/**
 * A member's team, generation by generation, with each member's current sponsor. The back office uses it for "change
 * user in generations": pick one of these and move them (and their own team with them) under someone else, without
 * typing a username. Generations count from the member being looked at: Gen 1 is who they sponsored, Gen 2 who those
 * sponsored. `generation` narrows it to one; without it the first `limit` members in generation order are returned.
 */
export async function teamByGeneration(db, userId, { generation = null, limit = 500 } = {}) {
  const [[m]] = await db.query('SELECT id, username, email FROM users WHERE id = ?', [userId]);
  if (!m) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
  const { config } = await currentSettings(db);
  const depth = Math.max(config.commissionLevels?.length ?? 4, 4);
  const g = Number.parseInt(generation, 10);
  const [rows] = await db.query(
    `WITH RECURSIVE t AS (SELECT id, sponsor_id, 1 AS g FROM users WHERE sponsor_id = ?
       UNION ALL SELECT x.id, x.sponsor_id, t.g + 1 FROM users x JOIN t ON x.sponsor_id = t.id WHERE t.g < 10)
     SELECT t.id, t.g AS generation, u.username, u.email, u.suspended_at, u.membership_expires_at, u.role,
            s.username AS sponsor_username, s.email AS sponsor_email
       FROM t JOIN users u ON u.id = t.id LEFT JOIN users s ON s.id = u.sponsor_id
      ${g > 0 ? 'WHERE t.g = ?' : ''} ORDER BY t.g, u.id LIMIT ?`,
    g > 0 ? [userId, g, limit + 1] : [userId, limit + 1],
  );
  const now = new Date();
  const members = rows.slice(0, limit).map((r) => ({
    id: Number(r.id),
    generation: Number(r.generation),
    username: r.username,
    email: r.email,
    sponsor: r.sponsor_username ?? r.sponsor_email ?? null,
    suspended: !!r.suspended_at,
    active: !!r.membership_expires_at && new Date(r.membership_expires_at) > now,
    staff: ['admin', 'superadmin'].includes(r.role),
  }));
  return {
    member: { id: Number(m.id), username: m.username, email: m.email },
    members,
    truncated: rows.length > limit,
    generations: [...new Set(members.map((r) => r.generation))].sort((a, b) => a - b),
    // The chain above the member, nearest first: who earns from what they buy, and the slots a moved member fills.
    upline: await uplineOf(db, m.id, depth),
    depth,
  };
}

/** A member by username (with or without the @) or by email, or null. */
export async function findMember(db, who) {
  const q = String(who ?? '').trim().replace(/^@/, '');
  if (!q) return null;
  return normaliseEmail(q) ? findUserByEmail(db, normaliseEmail(q)) : findUserByUsername(db, q);
}

/** Up to `limit` sponsors above a member, nearest first: the people who earn from what the member buys. */
async function uplineOf(conn, userId, limit) {
  const chain = [];
  let at = userId;
  for (let i = 0; i < limit; i += 1) {
    const [[row]] = await conn.query(
      'SELECT s.id, s.username, s.email FROM users u JOIN users s ON s.id = u.sponsor_id WHERE u.id = ?',
      [at],
    );
    if (!row) break;
    chain.push({ id: Number(row.id), username: row.username, email: row.email });
    at = row.id;
  }
  return chain;
}

async function teamSize(conn, userId) {
  const [[r]] = await conn.query(
    `WITH RECURSIVE t AS (SELECT id, 1 AS g FROM users WHERE sponsor_id = ?
       UNION ALL SELECT x.id, t.g + 1 FROM users x JOIN t ON x.sponsor_id = t.id WHERE t.g < 50)
     SELECT COUNT(*) AS n FROM t`,
    [userId],
  );
  return Number(r.n);
}

/**
 * Moves ONE member (and with them their whole team, who stay under them) to a new sponsor, by hand. `member` and
 * `sponsor` are a username or an email. Without `apply` it only reports what would change. Refuses a member or sponsor
 * that does not exist, the same person, a member already under that sponsor, and a sponsor from the member's own team
 * (that would make a loop). Recorded in `sponsor_changes` and the audit log. Commission already paid stays where it was
 * paid; the member's later purchases pay the new upline.
 * Returns { applied, member, from, to, team, uplineBefore, uplineAfter, warnings }.
 */
export async function changeSponsor(ctx, { member, sponsor, reason = null, apply = false, actorId = null, via = 'command line' }) {
  const why = String(reason ?? '').trim().slice(0, 300) || null;
  return withTx(ctx.db, async (conn) => {
    const m = await findMember(conn, member);
    if (!m) throw new ValidationError(`No member "${member}". Use their username (as chosen in the app) or their email.`);
    const to = await findMember(conn, sponsor);
    if (!to) throw new ValidationError(`No member "${sponsor}" to be the new sponsor. Use their username or their email.`);
    return moveUnder(conn, { m, to, why, apply, actorId, via });
  });
}

/**
 * The same move as changeSponsor, for the back office, where both members are already picked by id from the row that
 * was clicked and from the team list. Nothing is guessed from what was typed: an id that no longer exists is refused.
 */
export async function changeSponsorById(ctx, { userId, toUserId, reason = null, apply = false, actorId = null, via = 'back office' }) {
  const why = String(reason ?? '').trim().slice(0, 300) || null;
  return withTx(ctx.db, async (conn) => {
    const m = await findMemberById(conn, userId);
    if (!m) throw Object.assign(new Error('That member no longer exists'), { statusCode: 404 });
    const to = await findMemberById(conn, toUserId);
    if (!to) throw Object.assign(new Error('The member to move them under no longer exists'), { statusCode: 404 });
    return moveUnder(conn, { m, to, why, apply, actorId, via });
  });
}

async function findMemberById(conn, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  const [[u]] = await conn.query('SELECT id, username, email, role, sponsor_id, suspended_at, membership_expires_at FROM users WHERE id = ?', [n]);
  return u ?? null;
}

/**
 * One member under a new sponsor: the checks, the before/after upline, the warnings, the move and the audit entry.
 * Shared by the command line and the back office so both refuse and record exactly the same thing.
 */
async function moveUnder(conn, { m, to, why, apply, actorId, via }) {
  if (Number(m.id) === Number(to.id)) throw new ValidationError('A member cannot be their own sponsor.');
  if (Number(m.sponsor_id) === Number(to.id)) throw new ValidationError(`${m.username ?? m.email} is already under ${to.username ?? to.email}. Nothing to change.`);
  if (await wouldLoop(conn, m.id, to.id)) {
    throw new ValidationError(`${to.username ?? to.email} is in ${m.username ?? m.email}'s own team, so that would make a loop. Move ${to.username ?? to.email} out first.`);
  }
  const [[fromRow]] = m.sponsor_id
    ? await conn.query('SELECT id, username, email FROM users WHERE id = ?', [m.sponsor_id])
    : [[null]];
  const { config } = await currentSettings(conn);
  const depth = Math.max(config.commissionLevels?.length ?? 4, 1);
  const before = await uplineOf(conn, m.id, depth);
  const team = await teamSize(conn, m.id);

  const warnings = [];
  if (['admin', 'superadmin'].includes(m.role)) warnings.push('The member is staff.');
  if (to.suspended_at) warnings.push('The new sponsor is suspended.');
  if (to.membership_expires_at === null || new Date(to.membership_expires_at) <= new Date()) {
    warnings.push('The new sponsor has no active membership, so they earn nothing from this member until they renew.');
  }

  let applied = false;
  if (apply) {
    applied = await moveSponsor(conn, { userId: m.id, toSponsorId: to.id, source: 'manual', reason: why ?? 'Changed by hand', actorId });
    if (!applied) throw new ValidationError('Nothing was changed.');
    await audit(conn, {
      actorId, action: 'members.sponsor_changed',
      details: { memberId: Number(m.id), member: m.username ?? m.email, from: fromRow?.username ?? fromRow?.email ?? null, to: to.username ?? to.email, team, reason: why, via },
    });
  }
  const after = apply ? await uplineOf(conn, m.id, depth) : [{ id: Number(to.id), username: to.username, email: to.email }, ...(await uplineOf(conn, to.id, depth - 1))];
  return {
    applied,
    member: { id: Number(m.id), username: m.username, email: m.email },
    from: fromRow ? { id: Number(fromRow.id), username: fromRow.username, email: fromRow.email } : null,
    to: { id: Number(to.id), username: to.username, email: to.email },
    team, uplineBefore: before, uplineAfter: after, warnings, depth,
  };
}

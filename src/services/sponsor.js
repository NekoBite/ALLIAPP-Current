import { withTx } from '../db.js';
import { audit } from './audit.js';
import { currentSettings, ValidationError } from './settings.js';
import { findUserByUsername } from './users.js';

/**
 * Who sponsors whom, after sign-up.
 *
 * At sign-up the sponsor comes from the invite link. A sign-up without one (or with a link to a username that does not
 * exist) is placed under the default sponsor (`defaultSponsor`, a username, set in Settings), unless invite-only
 * sign-up is on, which still refuses it. After sign-up a sponsor changes only in two ways, each recorded in
 * `sponsor_changes` and the audit log:
 *   - `placeUnsponsored`: members who have no sponsor are placed under the default sponsor (staff, once, after it is set);
 *   - `relink` (from moving an old AURA RUN account over): a member placed under the default sponsor, or under nobody,
 *     goes back under their old AURA RUN sponsor. A sponsor chosen with an invite link is never replaced.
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

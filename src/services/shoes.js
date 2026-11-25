import { SHOE_TIERS } from './settings.js';
import { isActiveMember } from './users.js';

/**
 * The shoe tier a member runs with.
 *
 *   Leather  everyone, from sign-up.
 *   Silver   an active membership.
 *   Gold     an active membership and `goldDirectReferrals` direct referrals (Gen 1) on Silver or better: an active
 *            membership, or a Silver or Gold shoe set by staff or moved from an old AURA RUN account.
 *
 * The tier stored on the member (users.shoe_tier, set by staff or by moving an old account) is a floor: a member never
 * runs with less than it. The earned part follows the membership, so it drops back when the membership lapses.
 *
 * The tier from here sets a run's step rewards (steps and stars per reward, daily limit, paused tiers). The run cycles a
 * membership adds follow the tier the membership gives (Silver at least, src/services/purchase.js).
 */

const rank = (tier) => Math.max(0, SHOE_TIERS.indexOf(tier));
const higher = (a, b) => (rank(a) >= rank(b) ? a : b);

/** Pure: the tier from the stored floor, the membership and the count of Silver-or-better direct referrals. */
export function shoeTierFrom({ stored, membershipActive, silverDirects, goldDirectReferrals }) {
  const earned = !membershipActive ? 'leather' : silverDirects >= goldDirectReferrals ? 'gold' : 'silver';
  return higher(SHOE_TIERS.includes(stored) ? stored : 'leather', earned);
}

/** Direct referrals (Gen 1) on Silver or better right now. */
export async function silverDirectsOf(db, userId, now = new Date()) {
  const [[r]] = await db.query(
    "SELECT COUNT(*) AS n FROM users WHERE sponsor_id = ? AND (membership_expires_at > ? OR shoe_tier IN ('silver', 'gold'))",
    [userId, now],
  );
  return Number(r.n);
}

/**
 * The member's tier now, and what it is made of. `user` needs id, shoe_tier and membership_expires_at.
 * `membershipActive` can be passed to ask "what tier with a membership" (a purchase, before it is written).
 */
export async function shoeTierOf(db, user, config, { now = new Date(), membershipActive = isActiveMember(user, now) } = {}) {
  const silverDirects = await silverDirectsOf(db, user.id, now);
  const goldDirectReferrals = config.goldDirectReferrals;
  const tier = shoeTierFrom({ stored: user.shoe_tier, membershipActive, silverDirects, goldDirectReferrals });
  return { tier, stored: SHOE_TIERS.includes(user.shoe_tier) ? user.shoe_tier : 'leather', membershipActive, silverDirects, goldDirectReferrals };
}

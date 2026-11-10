/*
 * Referral rank: a badge from team size. Recognition only; it changes no commission rate.
 * Same ladder as the mobile app (alli-app: src/features/referrals/rank.ts). Keep the two in step.
 *
 * A classic script, so the member page and the back office can both load it with a plain
 * <script src>, and the test can import it for its side effect.
 */
(function (root) {
  /** Team size that unlocks each level, level 1 first. Everyone starts at level 1. */
  const THRESHOLDS = [0, 1, 3, 5, 10, 25, 50, 100, 250, 500];

  function rankForTeamSize(teamSize) {
    const size = Number.isFinite(teamSize) ? Math.max(0, Math.floor(teamSize)) : 0;
    let level = 1;
    for (let i = 1; i < THRESHOLDS.length; i += 1) if (size >= THRESHOLDS[i]) level = i + 1;
    if (level === THRESHOLDS.length) return { level, nextAt: null, toNext: 0, progress: 1 };
    const from = THRESHOLDS[level - 1];
    const nextAt = THRESHOLDS[level];
    return { level, nextAt, toNext: nextAt - size, progress: (size - from) / (nextAt - from) };
  }

  root.ALLI_RANK = { THRESHOLDS, MAX: THRESHOLDS.length, rankForTeamSize, badge: (level) => `/img/rank/level-${level}.png` };
})(globalThis);

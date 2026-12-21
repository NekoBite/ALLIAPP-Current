/**
 * Seasonal themes for the member site's front page (and, through /api/public/season, any other site that wants to
 * follow the same switch). The front page draws each theme; this file only decides which one is on.
 *
 * The calendar here is the same as alli-app's `src/features/landing/season.ts`. Change both together: the app works
 * the dates out on each visitor's own calendar, the server on UTC (for the back office and other sites).
 *
 * Settings (see settings.js):
 *   siteSeason       'auto' (follow the calendar), 'off' (never), or one theme's id (always, until siteSeasonUntil)
 *   siteSeasonUntil  'YYYY-MM-DD' or '': the last day a chosen theme stays on; the day after, it goes back to 'auto'
 *   siteSeasonsOff   theme ids the calendar skips in 'auto'
 */

/** Theme ids in priority order: when two overlap (Halloween falls in autumn), the earlier wins. */
export const SEASON_IDS = Object.freeze([
  'newyear', 'christmas', 'valentines', 'lunarnewyear', 'easter', 'mothersday', 'fathersday', 'halloween', 'thanksgiving', 'summer', 'fall',
]);

export const SEASON_NAMES = Object.freeze({
  newyear: 'New Year',
  christmas: 'Christmas',
  lunarnewyear: 'Lunar New Year',
  valentines: "Valentine's Day",
  easter: 'Easter',
  mothersday: "Mother's Day",
  fathersday: "Father's Day",
  halloween: 'Halloween',
  thanksgiving: 'Thanksgiving',
  summer: 'Summer',
  fall: 'Autumn',
});

const DAY = 86_400_000;

/**
 * Lunar New Year's Day by year. It follows the Chinese lunisolar calendar, which has no short formula, so the dates are
 * listed; a year past the table simply has no Lunar New Year theme until it is extended.
 */
export const LUNAR_NEW_YEAR = Object.freeze({
  2025: [1, 29], 2026: [2, 17], 2027: [2, 6], 2028: [1, 26], 2029: [2, 13], 2030: [2, 3],
  2031: [1, 23], 2032: [2, 11], 2033: [1, 31], 2034: [2, 19], 2035: [2, 8], 2036: [1, 28],
});
const utc = (y, m, d) => Date.UTC(y, m - 1, d);

/** Easter Sunday (Gregorian), as [month, day]. */
export function easterSunday(y) {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

/** The n-th given weekday (0 = Sunday) of a month, as a UTC timestamp. */
function nthWeekday(y, m, weekday, n) {
  const first = new Date(utc(y, m, 1)).getUTCDay();
  return utc(y, m, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
}

/** Each theme's dates in a year, as [first day, last day] UTC timestamps. New Year is the one that starts in this year. */
export function seasonWindows(y) {
  const [em, ed] = easterSunday(y);
  const easter = utc(y, em, ed);
  const mothers = nthWeekday(y, 5, 0, 2); // second Sunday of May
  const fathers = nthWeekday(y, 6, 0, 3); // third Sunday of June
  const thanks = nthWeekday(y, 11, 4, 4); // fourth Thursday of November
  const lny = LUNAR_NEW_YEAR[y] ? utc(y, ...LUNAR_NEW_YEAR[y]) : null;
  return {
    newyear: [utc(y, 12, 27), utc(y + 1, 1, 5)],
    christmas: [utc(y, 12, 1), utc(y, 12, 26)],
    // Three days before, to the Lantern Festival (the 15th day). No dates: a window that never matches.
    lunarnewyear: lny ? [lny - 3 * DAY, lny + 14 * DAY] : [0, -1],
    valentines: [utc(y, 2, 7), utc(y, 2, 14)],
    easter: [easter - 7 * DAY, easter + DAY], // Palm Sunday to Easter Monday
    mothersday: [mothers - 6 * DAY, mothers],
    fathersday: [fathers - 6 * DAY, fathers],
    halloween: [utc(y, 10, 17), utc(y, 10, 31)],
    thanksgiving: [thanks - 6 * DAY, thanks + 3 * DAY], // the week before, to the Sunday after
    summer: [utc(y, 6, 1), utc(y, 8, 31)],
    fall: [utc(y, 9, 1), utc(y, 11, 30)],
  };
}

/**
 * The theme a calendar day falls in, skipping `skip`, or 'none'. Lunar New Year and Valentine's Day can overlap: Lunar
 * New Year wins from its New Year's Day to the 7th day; on the other days Valentine's Day wins its own week.
 */
export function seasonOn(y, m, d, skip = []) {
  const t = utc(y, m, d);
  const now = seasonWindows(y);
  const last = seasonWindows(y - 1); // last year's New Year runs into January
  const inside = ([from, to]) => t >= from && t <= to;
  const lny = now.lunarnewyear;
  if (!skip.includes('lunarnewyear') && inside([lny[0] + 3 * DAY, lny[0] + 10 * DAY])) return 'lunarnewyear';
  for (const id of SEASON_IDS) {
    if (skip.includes(id)) continue;
    if (inside(now[id]) || inside(last[id])) return id;
  }
  return 'none';
}

const ymd = (ts) => new Date(ts).toISOString().slice(0, 10);

/**
 * The mode visitors get, from the settings, on a UTC date ('YYYY-MM-DD'): a chosen theme whose end date has passed
 * goes back to 'auto'.
 */
export function effectiveMode(config, today = ymd(Date.now())) {
  const mode = config.siteSeason ?? 'auto';
  if (SEASON_IDS.includes(mode) && config.siteSeasonUntil && today > config.siteSeasonUntil) return 'auto';
  return mode;
}

/** What the public endpoints send: the mode, the skipped themes, and the theme on today (UTC). */
export function publicSeason(config, now = new Date()) {
  const today = ymd(now.getTime());
  const mode = effectiveMode(config, today);
  const skip = [...(config.siteSeasonsOff ?? [])];
  const active = mode === 'off' ? 'none' : mode === 'auto' ? seasonOn(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(), skip) : mode;
  return { mode, skip, active };
}

/** This year's calendar for the back office: every theme with its dates, in date order. */
export function seasonCalendar(year) {
  const w = seasonWindows(year);
  return SEASON_IDS.filter((id) => w[id][0] <= w[id][1]).map((id) => ({ id, name: SEASON_NAMES[id], from: ymd(w[id][0]), to: ymd(w[id][1]) })).sort((a, b) => a.from.localeCompare(b.from));
}

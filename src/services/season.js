/**
 * The seasonal-theme calendar and switch logic. Plain JavaScript, no dependencies, same file in every project that uses
 * it. This is the single source of truth: `festive/festive.js` repeats the calendar for plain websites and a test
 * (test/festive.test.js) fails if the two ever disagree.
 *
 * It decides which theme is on; each site draws the theme itself.
 *
 * The switch (the five settings a back office stores):
 *   siteSeason       'auto' (follow the calendar), 'off' (never), or one theme's id (always, until siteSeasonUntil)
 *   siteSeasonUntil  'YYYY-MM-DD' or '': the last day a chosen theme stays on; the day after, it goes back to 'auto'
 *   siteSeasonsOff   theme ids the calendar skips in 'auto'
 *   siteSeasonDates  dates an admin picked in place of the calendar's: { themeId: { year: { from, to } } }, where year is
 *                    the year of the occurrence being replaced (New Year 2026 is the one that starts in December 2026)
 *   siteSeasonMessages  the admin's own words: { themeId: { greeting, headline, line, message } }, each one optional
 *
 * Origin: NekoBite/ALLIAPP-Current `src/services/season.js` and NekoBite/alli-app `src/features/landing/season.ts`
 * (the same calendar in TypeScript, working on the visitor's own date).
 */

/** Theme ids in priority order: when two overlap (Halloween falls in autumn), the earlier wins. */
export const SEASON_IDS = Object.freeze([
  'newyear', 'christmas', 'valentines', 'lunarnewyear', 'easter', 'mothersday', 'fathersday', 'halloween', 'thanksgiving', 'summer', 'fall', 'spring', 'winter',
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
  spring: 'Spring',
  winter: 'Winter',
});

/**
 * The words each theme starts with. An admin's own (`siteSeasonMessages`) replace them one by one.
 *   greeting  the pill on the front page and the title of the seasonal card
 *   headline  the front page headline's first sentence
 *   line      one of the lines that change above the headline
 *   message   the sentence under the greeting on the seasonal card
 * ALLI APP (`src/features/landing/themes.ts`) and `festive.js` (greeting and message) repeat these: change them together.
 */
export const SEASON_TEXT = Object.freeze({
  newyear: { greeting: 'Happy New Year', headline: 'New Year. New Stride.', line: 'Start the year on the right foot.', message: 'New year, fresh laces. Here is to twelve months of good miles.' },
  christmas: { greeting: 'Merry Christmas', headline: 'Run Through the Snow.', line: 'Merry Christmas from ALLI.', message: 'May your days be merry, bright and full of happy steps.' },
  valentines: { greeting: "Happy Valentine's Day", headline: 'Run With Heart.', line: 'Bring someone you love along.', message: 'Every step is sweeter side by side. Take someone you love for a walk.' },
  lunarnewyear: { greeting: 'Happy Lunar New Year', headline: 'Lucky Steps Ahead.', line: 'Happy Lunar New Year from ALLI.', message: 'Wishing you health, happiness and a lucky path all year long.' },
  easter: { greeting: 'Happy Easter', headline: 'Hop Into Spring.', line: 'Fresh starts, fresh steps.', message: 'Hop outside, breathe in and enjoy a bright, colourful day.' },
  mothersday: { greeting: "Happy Mother's Day", headline: 'Every Step For Mom.', line: 'Take Mom for a walk today.', message: 'To the one who walked beside us first: thank you, Mom.' },
  fathersday: { greeting: "Happy Father's Day", headline: 'Every Step For Dad.', line: 'Race Dad around the block.', message: 'To the one who taught us to keep going: thank you, Dad.' },
  halloween: { greeting: 'Happy Halloween', headline: 'Run If You Dare.', line: 'Trick or treat? Treat your legs.', message: 'Something is following you. Do not worry, it is only your shadow.' },
  thanksgiving: { greeting: 'Happy Thanksgiving', headline: 'Thankful For Every Step.', line: 'Walk off the feast.', message: 'Grateful for every step, and for everyone who takes them with us.' },
  summer: { greeting: 'Hello Summer', headline: 'Run The Summer.', line: 'Beat the heat: run early.', message: 'Sun up, shades on. Drink some water and chase the sea breeze.' },
  fall: { greeting: 'Hello Autumn', headline: 'Fall Into Stride.', line: 'Crisp air. Fresh miles.', message: 'Golden leaves, cool air and a path that crunches underfoot.' },
  spring: { greeting: 'Hello Spring', headline: 'Bloom With Every Step.', line: 'New season. New path.', message: 'The flowers are out. Step outside and bloom along with them.' },
  winter: { greeting: 'Hello Winter', headline: 'Glow Through The Cold.', line: 'Warm up. Head out.', message: 'Wrap up warm, step into the frost and leave the first footprints.' },
});

/** The longest each text may be, in characters: what still fits a phone. */
export const SEASON_TEXT_MAX = Object.freeze({ greeting: 40, headline: 40, line: 60, message: 140 });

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

/** A real 'YYYY-MM-DD' as a UTC timestamp, else null. */
function parseDay(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const ts = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(ts) || new Date(ts).toISOString().slice(0, 10) !== text ? null : ts;
}

/**
 * An admin-picked range for the occurrence of `year`, as [first day, last day], or null if it is missing or not usable:
 * two real dates, in order, at most 366 days, both within a year of `year`.
 */
function pickedWindow(range, year) {
  const from = parseDay(range?.from);
  const to = parseDay(range?.to);
  if (from === null || to === null || to < from || to - from > 365 * DAY) return null;
  const near = (ts) => Math.abs(new Date(ts).getUTCFullYear() - year) <= 1;
  return near(from) && near(to) ? [from, to] : null;
}

/** Checks `siteSeasonDates` before it is saved. Returns a clean copy; throws on anything that is not usable. */
export function cleanSeasonDates(input) {
  const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(input)) throw new Error('siteSeasonDates must be an object');
  const out = {};
  for (const [id, years] of Object.entries(input)) {
    if (!SEASON_IDS.includes(id) || !isMap(years)) throw new Error(`unknown theme or bad value: ${id}`);
    for (const [year, range] of Object.entries(years)) {
      if (!/^\d{4}$/.test(year) || !pickedWindow(range, Number(year))) throw new Error(`bad dates for ${id} ${year}`);
      out[id] ??= {};
      out[id][year] = { from: range.from, to: range.to };
    }
  }
  return out;
}

/**
 * Checks `siteSeasonMessages` before it is saved: `{ themeId: { greeting, headline, line, message } }`. Spaces and line
 * breaks are tidied to single spaces; an empty text, or one that repeats the standard one, is dropped (the standard one
 * shows). Throws on an unknown theme or field, and on a text that is too long.
 */
export function cleanSeasonMessages(input) {
  const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(input)) throw new Error('siteSeasonMessages must be an object');
  const out = {};
  for (const id of Object.keys(input)) if (!SEASON_IDS.includes(id) || !isMap(input[id])) throw new Error(`unknown theme or bad value: ${id}`);
  for (const id of SEASON_IDS) {
    for (const [field, value] of Object.entries(input[id] ?? {})) {
      const max = Object.hasOwn(SEASON_TEXT_MAX, field) ? SEASON_TEXT_MAX[field] : null;
      if (max === null || typeof value !== 'string') throw new Error(`unknown text or bad value: ${id} ${field}`);
      const text = value.replace(/[\s\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu, ' ').trim();
      if ([...text].length > max) throw new Error(`the ${field} for ${SEASON_NAMES[id]} is longer than ${max} characters`);
      if (text && text !== SEASON_TEXT[id][field]) (out[id] ??= {})[field] = text;
    }
  }
  return out;
}

/**
 * Each theme's dates in a year, as [first day, last day] UTC timestamps. New Year is the one that starts in this year.
 * A range an admin picked for that year (`dates`) replaces the calendar's.
 */
export function seasonWindows(y, dates = {}) {
  const windows = presetWindows(y);
  for (const id of SEASON_IDS) windows[id] = pickedWindow(dates?.[id]?.[y], y) ?? windows[id];
  return windows;
}

/** The calendar's own dates for a year. */
function presetWindows(y) {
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
    spring: [utc(y, 3, 1), utc(y, 5, 31)],
    winter: [utc(y, 12, 1), utc(y + 1, 3, 1) - DAY], // to the last day of February; the one that starts in this year
  };
}

/**
 * The theme a calendar day falls in, skipping `skip`, or 'none'. Lunar New Year and Valentine's Day can overlap: Lunar
 * New Year wins from its New Year's Day to the 7th day; on the other days Valentine's Day wins its own week. `dates` is
 * `siteSeasonDates`.
 */
export function seasonOn(y, m, d, skip = [], dates = {}) {
  const t = utc(y, m, d);
  // Last year's New Year runs into January, and a picked range may start in the year before its occurrence.
  const years = [y - 1, y, y + 1].map((year) => seasonWindows(year, dates));
  const inside = ([from, to]) => t >= from && t <= to;
  const day = LUNAR_NEW_YEAR[y] ? utc(y, ...LUNAR_NEW_YEAR[y]) : null;
  if (!skip.includes('lunarnewyear') && day !== null && inside([day, day + 7 * DAY]) && years.some((w) => inside(w.lunarnewyear))) return 'lunarnewyear';
  for (const id of SEASON_IDS) {
    if (skip.includes(id)) continue;
    if (years.some((w) => inside(w[id]))) return id;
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

/** What the public endpoints send: the mode, the skipped themes, the theme on today (UTC), any picked dates and any edited texts. */
export function publicSeason(config, now = new Date()) {
  const today = ymd(now.getTime());
  const mode = effectiveMode(config, today);
  const skip = [...(config.siteSeasonsOff ?? [])];
  const active = mode === 'off' ? 'none' : mode === 'auto' ? seasonOn(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(), skip, config.siteSeasonDates) : mode;
  const out = { mode, skip, active };
  if (Object.keys(config.siteSeasonDates ?? {}).length) out.dates = config.siteSeasonDates;
  if (Object.keys(config.siteSeasonMessages ?? {}).length) out.messages = config.siteSeasonMessages;
  return out;
}

/**
 * One year's calendar for the back office: every theme with its dates, in date order. `from` and `to` are what visitors
 * get; `presetFrom` and `presetTo` are the calendar's own (null if it has none); `custom` says an admin picked them.
 * `year` is the key to save a picked range under.
 */
export function seasonCalendar(year, dates = {}) {
  const preset = presetWindows(year);
  const w = seasonWindows(year, dates);
  const has = ([from, to]) => from <= to;
  return SEASON_IDS.filter((id) => has(w[id])).map((id) => ({
    id,
    name: SEASON_NAMES[id],
    year,
    from: ymd(w[id][0]),
    to: ymd(w[id][1]),
    presetFrom: has(preset[id]) ? ymd(preset[id][0]) : null,
    presetTo: has(preset[id]) ? ymd(preset[id][1]) : null,
    custom: Boolean(pickedWindow(dates?.[id]?.[year], year)),
  })).sort((a, b) => a.from.localeCompare(b.from));
}

/**
 * The themes that show instead of `id` on some of the days from `from` to `to`, as [{ id, name, days }], most days first.
 * For the back office, to say which theme hides which when their dates overlap.
 */
export function seasonHiddenBy(id, from, to, skip = [], dates = {}) {
  const days = new Map();
  if (!skip.includes(id)) {
    for (let t = parseDay(from); t <= parseDay(to); t += DAY) {
      const d = new Date(t);
      const on = seasonOn(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), skip, dates);
      if (on !== id && on !== 'none') days.set(on, (days.get(on) ?? 0) + 1);
    }
  }
  return [...days].map(([other, n]) => ({ id: other, name: SEASON_NAMES[other], days: n })).sort((a, b) => b.days - a.days);
}

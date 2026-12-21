import { test } from 'node:test';
import assert from 'node:assert/strict';
import { easterSunday, seasonOn, effectiveMode, publicSeason, seasonCalendar, SEASON_IDS } from '../src/services/season.js';

test('Easter Sunday is worked out for any year', () => {
  assert.deepEqual(easterSunday(2026), [4, 5]);
  assert.deepEqual(easterSunday(2027), [3, 28]);
  assert.deepEqual(easterSunday(2028), [4, 16]);
});

test('each theme falls on its dates', () => {
  const cases = [
    [[2026, 12, 21], 'christmas'], [[2026, 12, 26], 'christmas'],
    [[2026, 12, 27], 'newyear'], [[2027, 1, 1], 'newyear'], [[2027, 1, 5], 'newyear'], [[2027, 1, 6], 'none'],
    [[2027, 2, 14], 'valentines'], [[2027, 2, 21], 'none'],
    [[2027, 3, 21], 'easter'], [[2027, 3, 29], 'easter'], [[2027, 3, 30], 'none'],
    [[2027, 5, 9], 'mothersday'], [[2027, 5, 3], 'mothersday'], [[2027, 5, 10], 'none'],
    [[2027, 6, 20], 'fathersday'], [[2027, 6, 13], 'summer'], [[2027, 7, 15], 'summer'],
    [[2027, 9, 15], 'fall'], [[2027, 10, 17], 'halloween'], [[2027, 10, 31], 'halloween'], [[2027, 11, 1], 'fall'],
    [[2027, 11, 25], 'thanksgiving'], [[2027, 11, 19], 'thanksgiving'], [[2027, 11, 28], 'thanksgiving'], [[2027, 11, 29], 'fall'],
  ];
  for (const [[y, m, d], want] of cases) assert.equal(seasonOn(y, m, d), want, `${y}-${m}-${d}`);
});

test('Lunar New Year runs from three days before to the Lantern Festival, and shares February with Valentine\'s Day', () => {
  // 2026: New Year's Day 17 Feb, after Valentine's week.
  assert.equal(seasonOn(2026, 2, 14), 'valentines');
  assert.equal(seasonOn(2026, 2, 15), 'lunarnewyear');
  assert.equal(seasonOn(2026, 2, 13), 'valentines');
  assert.equal(seasonOn(2026, 2, 17), 'lunarnewyear');
  assert.equal(seasonOn(2026, 3, 3), 'lunarnewyear');
  assert.equal(seasonOn(2026, 3, 4), 'none');
  // 2029: New Year's Day 13 Feb, inside Valentine's week: Valentine's until the 12th, then Lunar New Year.
  assert.equal(seasonOn(2029, 2, 10), 'valentines');
  assert.equal(seasonOn(2029, 2, 14), 'lunarnewyear');
  assert.equal(seasonOn(2029, 2, 9), 'valentines');
  // 2027: New Year's Day 6 Feb; its first week runs to 13 Feb, then Valentine's Day itself, then the rest to the 20th.
  assert.equal(seasonOn(2027, 2, 3), 'lunarnewyear');
  assert.equal(seasonOn(2027, 2, 6), 'lunarnewyear');
  assert.equal(seasonOn(2027, 2, 14), 'valentines');
  assert.equal(seasonOn(2027, 2, 15), 'lunarnewyear');
  assert.equal(seasonOn(2027, 2, 20), 'lunarnewyear');
  // Past the table: no Lunar New Year.
  assert.equal(seasonOn(2040, 2, 20), 'none');
});

test('a skipped theme gives way to the next one, or to none', () => {
  assert.equal(seasonOn(2027, 10, 31, ['halloween']), 'fall');
  assert.equal(seasonOn(2027, 6, 20, ['fathersday']), 'summer');
  assert.equal(seasonOn(2026, 12, 21, ['christmas']), 'none');
});

test('a chosen theme stays on until its end date, then the calendar takes over', () => {
  const cfg = { siteSeason: 'valentines', siteSeasonUntil: '2026-12-31', siteSeasonsOff: [] };
  assert.equal(effectiveMode(cfg, '2026-12-31'), 'valentines');
  assert.equal(effectiveMode(cfg, '2027-01-01'), 'auto');
  assert.equal(effectiveMode({ ...cfg, siteSeasonUntil: '' }, '2030-01-01'), 'valentines');
});

test('the public answer: mode, skipped themes and the theme on today', () => {
  const day = new Date(Date.UTC(2026, 11, 21, 12));
  assert.deepEqual(publicSeason({ siteSeason: 'auto', siteSeasonUntil: '', siteSeasonsOff: [] }, day), { mode: 'auto', skip: [], active: 'christmas' });
  assert.deepEqual(publicSeason({ siteSeason: 'off', siteSeasonUntil: '', siteSeasonsOff: [] }, day), { mode: 'off', skip: [], active: 'none' });
  assert.deepEqual(publicSeason({ siteSeason: 'summer', siteSeasonUntil: '', siteSeasonsOff: ['fall'] }, day), { mode: 'summer', skip: ['fall'], active: 'summer' });
  assert.deepEqual(publicSeason({}, day).mode, 'auto');
});

test('the calendar lists every theme once a year, in date order', () => {
  const cal = seasonCalendar(2027);
  assert.deepEqual([...cal.map((c) => c.id)].sort(), [...SEASON_IDS].sort());
  assert.deepEqual(cal.map((c) => c.from), [...cal.map((c) => c.from)].sort());
  assert.deepEqual(cal.find((c) => c.id === 'easter'), { id: 'easter', name: 'Easter', from: '2027-03-21', to: '2027-03-29' });
});

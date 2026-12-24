import { toUnits, fromUnits } from '../lib/money.js';
import { audit } from './audit.js';
import { SEASON_IDS, cleanSeasonDates, cleanSeasonMessages } from './season.js';

export class ValidationError extends Error {
  constructor(message) { super(message); this.statusCode = 400; }
}

const MAX_LEVELS = 20;

/**
 * Withdrawal settings. Older saved settings don't have these keys, so they are filled from here.
 * Defaults are the cautious launch values: withdrawals off, every request reviewed by an admin.
 */
export const SETTING_DEFAULTS = Object.freeze({
  // Maintenance mode closes the member site (the back office stays open).
  maintenanceMode: false,
  maintenanceMessage: 'ALLI APP is being upgraded. Please check back soon.',
  // When on, new accounts can only be created through a valid invite link.
  referralRequired: false,
  // Username of the member every sign-up without an invite link is placed under. '' = none.
  defaultSponsor: '',
  // A member whose new email is an old AURA RUN account's email moves that account over themselves, at once.
  // Off: staff review every one.
  legacyAutoClaim: true,
  // Also for old accounts the old panel did not mark Verified (the sign-in code proved the email all the same).
  legacyAutoClaimUnverified: true,
  // Whether a new member is asked "Were you an AURA RUN member?" right after signing up. Off: the step is not shown at
  // sign-up; the member gets a notice (bell and email) that opens it instead (see legacy.js, legacyNoticeAtSignup).
  legacyStepAtSignup: true,
  // Whether members can see their old AURA RUN team in the team tree (it is hidden until each member ticks a switch). Off: the
  // old team is never sent to the app.
  oldTeamVisible: true,
  // Migration campaign: days of free membership for an old Silver or Gold account, from the moment it is moved
  // (the member's own same-email move, or staff approving it). 0 = off.
  legacyFreeMembershipDays: 30,
  withdrawalsEnabled: false,
  // ALLI withdrawals (ALLI held in ALLI APP, sent as the ALLI token from the hot wallet).
  alliWithdrawalsEnabled: false,
  // On: ALLI withdrawals that pass every check go straight to the payout queue, with no staff review. Off: staff review each one.
  alliAutoWithdraw: false,
  minAlliWithdrawal: '1000',
  alliWithdrawalFee: '0',
  dailyAlliWithdrawalLimit: '0',
  // Off: a member with no active membership (never bought one, or let it run out) may withdraw only USDT they deposited themselves (not commission,
  // adjustments or old-account credit). Stops accounts made only to farm free credit from cashing it out.
  freeTierWithdrawals: true,
  // Member-to-member transfers: USDT, or ALLI held in the app, sent to another member instantly (no fee, no review,
  // final). Off at launch: the owner turns them on from the back office once they are happy with the limits.
  transfersEnabled: false,
  minTransferUsdt: '1',
  // 0 = no daily limit. Applies to the USDT sent in the last 24 h.
  dailyTransferUsdt: '500',
  minTransferAlli: '100',
  dailyTransferAlli: '5000',
  // Superadmins are emailed, and the back office turns red, when the hot wallet's BNB (gas) falls below this.
  hotWalletAlertBnb: '0.02',
  minWithdrawal: '10',
  withdrawalFee: '0',
  dailyWithdrawalLimit: '1000',
  // Requests at or below this amount skip admin review. '0' = review everything.
  autoApproveBelow: '0',
  // Extra run cycles a member can buy on top of their membership. Price '0' = not for sale.
  extraRunPrice: '0',
  extraRunMaxPerMonth: 300, // per member per calendar month (UTC); 0 = no cap
  // When on, extra-run purchases pay the PERCENT commission levels. Fixed-USDT levels apply to
  // memberships only (a fixed 5 USDT on a 0.83 USDT purchase would pay out more than it earned).
  extraRunCommission: true,
  // With requireActiveMembership on: a lapsed sponsor's share rolls up to the nearest active upline instead of staying with the platform.
  rollupCommission: false,
  // Free run cycles given once to every new member at sign-up. 0 = off. Not revenue, pays no commission.
  signupRunCycles: 1,
  // The most run cycles one manual change by staff may add or remove.
  maxRunCycleAdjustment: 300,
  // Reference value of one Alli star in USD, shown on the site (display only: stars cannot be redeemed yet). '0' hides it.
  starValue: '1',
  // The most stars one manual change by staff may add or remove. Low on purpose: a star has a reference value of 1 USD.
  maxStarAdjustment: 100,
  // The "Start test run" button on the member site (for accounts without a membership). Off removes it and refuses web test
  // runs; the app's endpoint is unaffected.
  webTestRun: true,
  // The seasonal theme (src/services/season.js): 'auto' follows the calendar, 'off' never shows one, a theme's
  // id shows it now. `siteSeasonUntil` ('YYYY-MM-DD', UTC) is the last day a chosen theme stays on before going back to
  // 'auto' ('' = until changed). `siteSeasonsOff` lists themes the calendar skips. `siteSeasonDates` holds From and To dates picked in
  // place of the calendar's ({ themeId: { year: { from, to } } }), `siteSeasonMessages` a theme's edited words
  // ({ themeId: { greeting, headline, line, message } }); what is not in them is the calendar's date and the standard text.
  siteSeason: 'auto',
  siteSeasonUntil: '',
  siteSeasonsOff: [],
  siteSeasonDates: {},
  siteSeasonMessages: {},
  // Step rewards, per shoe tier (the NFT shoe model): every `stepsPerReward` steps is one reward, which uses one run cycle
  // and pays `starsPerReward` stars. `dailyStarLimit` caps the stars a member can earn per day (UTC); 0 = no limit.
  // `runsPerRenewal` run cycles are added with every membership purchase or renewal. An inactive tier cannot start runs.
  shoeTiers: {
    leather: { stepsPerReward: 200, starsPerReward: 1, dailyStarLimit: 0, runsPerRenewal: 1, active: true },
    silver: { stepsPerReward: 200, starsPerReward: 1, dailyStarLimit: 0, runsPerRenewal: 30, active: true },
    gold: { stepsPerReward: 200, starsPerReward: 2, dailyStarLimit: 0, runsPerRenewal: 30, active: true },
  },
  // How a member moves up a tier (src/services/shoes.js): an active membership gives Silver; an active membership and
  // this many direct referrals (Gen 1) on Silver or better gives Gold. The earned tier sets step rewards only: the run
  // cycles a membership adds follow the shoe set on the member.
  goldDirectReferrals: 5,
  // The most steps a run is credited per minute it lasted. 0 = no limit: every step the app counts is paid.
  maxStepsPerMinute: 0,
  // Star → ALLI swap. One star is worth `starValue` USDT of ALLI, at `alliPriceUsdt` USDT per ALLI.
  // The swap stays closed until staff set the ALLI price and switch it on.
  alliPriceUsdt: '0',
  swapEnabled: false,
  swapMinStars: 1,
  // Garden staking (docs/garden-design.md). Five pools, one tree each. Every sale pays each pool `pctOfSale` % of its price,
  // shared by the seeds staked in it: a staker's share is their seeds ÷ `capSeeds` (1,000 seeds of 1,000,000 ALLI =
  // 1,000,000,000 ALLI), and the part of a pool nobody has staked stays with the platform. Paid straight to the wallet.
  // Who stakes: `memberStaking` lets members stake themselves (otherwise only staff give seeds); `whitelistOnly` limits
  // that to the pool's whitelist (garden_whitelist); `requireMembership` to members with an active ALLI RUN membership.
  // members (pool 1): the client's OTC stakers, whitelist only; public (pool 2): ALLI RUN members; investors and owner:
  // given by staff; usdt: anyone buys seeds with USDT (off at launch). Staff can give seeds in any pool.
  // `seedCurrency` is what `seedSize` is in and what a member pays a new seed with, 'ALLI' or 'USDT', on any pool. Seeds
  // already planted keep what they were bought with. `returnCurrency` is what a seed comes out as after the lock, and
  // `returnSize` how much of it per seed, fixed on planting day ('' = what was paid in: the same amount in the same
  // currency, or its worth in the other at that day's ALLI price).
  gardenEnabled: false,
  gardenPools: {
    members: { active: false, pctOfSale: '4', seedSize: '1000000', seedCurrency: 'ALLI', returnSize: '', returnCurrency: 'ALLI', capSeeds: 1000, memberStaking: true, whitelistOnly: true, requireMembership: false },
    public: { active: false, pctOfSale: '4', seedSize: '1000000', seedCurrency: 'ALLI', returnSize: '', returnCurrency: 'ALLI', capSeeds: 1000, memberStaking: true, whitelistOnly: false, requireMembership: true },
    investors: { active: false, pctOfSale: '4', seedSize: '1000000', seedCurrency: 'ALLI', returnSize: '', returnCurrency: 'ALLI', capSeeds: 1000, memberStaking: false, whitelistOnly: false, requireMembership: false },
    owner: { active: false, pctOfSale: '12', seedSize: '1000000', seedCurrency: 'ALLI', returnSize: '', returnCurrency: 'ALLI', capSeeds: 1000, memberStaking: false, whitelistOnly: false, requireMembership: false },
    usdt: { active: false, pctOfSale: '0', seedSize: '100', seedCurrency: 'USDT', returnSize: '', returnCurrency: 'ALLI', capSeeds: 1000, memberStaking: true, whitelistOnly: false, requireMembership: false },
  },
  // Recorded for every sale while the Garden is on (the back office reports them; nothing is sent on-chain yet).
  // ALLI charged each time a member collects the fruit of more than one tree in one tap. 0 = free. One tree at a time is free.
  gardenCollectAllFeeAlli: '0',
  gardenBuybackPct: '20',
  gardenTeamPct: '6',
  gardenLockMonths: 3,
  // Decimals the app shows for a Garden reward below 0.1 USDT (from 0.1 up it shows one). Smaller than that reads "< 0.000001".
  gardenRewardDecimals: 6,
  gardenPlantApproval: true,
  // Shows the Garden referral program in the app (the "Invite gardeners" banner, the program in the referral pages).
  gardenReferralVisible: true,
  // How the app shows the owner's pool: 'report' = a dividend dashboard only (no tree, no fruit); 'tree' = the Diamond tree, which
  // can be planted and its diamonds collected like any tree (for the owner to demo). Money is paid the same either way.
  gardenOwnerView: 'report',
  gardenCommission: { levels: [], requireActiveMembership: true, onStaffPlantings: false },
});
export const SHOE_TIERS = Object.freeze(['leather', 'silver', 'gold']);
export const SHOE_TIER_NAMES = Object.freeze({ leather: 'Leather', silver: 'Silver', gold: 'Gold' });
export const WITHDRAWAL_DEFAULTS = SETTING_DEFAULTS;

function parseJson(v) {
  return typeof v === 'string' ? JSON.parse(v) : v;
}

/** Latest settings version: { id, config, createdAt }. */
export async function currentSettings(db, { forUpdate = false } = {}) {
  const [rows] = await db.query(
    `SELECT id, config, created_at FROM config_versions ORDER BY id DESC LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
  );
  if (!rows.length) throw new Error('No settings found — run migrations');
  return {
    id: rows[0].id,
    config: { ...SETTING_DEFAULTS, ...parseJson(rows[0].config) },
    createdAt: rows[0].created_at,
  };
}

/**
 * Commission for one level on a given price, in base units.
 * percent: value is a percentage of the price ("10" = 10%, "2.5" = 2.5%).
 * fixed:   value is a USDT amount.
 */
export function levelAmount(level, priceUnits) {
  const v = toUnits(level.value);
  if (level.type === 'fixed') return v;
  // price * pct / 100, with pct carried at 18 decimals.
  return (priceUnits * v) / (100n * 10n ** 18n);
}

function validateShoeTiers(tiers) {
  if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) throw new ValidationError('shoeTiers must be an object');
  const extra = Object.keys(tiers).filter((k) => !SHOE_TIERS.includes(k));
  if (extra.length) throw new ValidationError(`Unknown shoe tier: ${extra.join(', ')}`);
  const out = {};
  for (const key of SHOE_TIERS) {
    const t = { ...SETTING_DEFAULTS.shoeTiers[key], ...(tiers[key] ?? {}) };
    const name = SHOE_TIER_NAMES[key];
    const whole = (field, label, min, max) => {
      if (!Number.isInteger(t[field]) || t[field] < min || t[field] > max) {
        throw new ValidationError(`${name}: ${label} must be a whole number from ${min} to ${max}`);
      }
      return t[field];
    };
    out[key] = {
      stepsPerReward: whole('stepsPerReward', 'required steps', 10, 1000000),
      starsPerReward: whole('starsPerReward', 'stars per reward', 1, 1000),
      dailyStarLimit: whole('dailyStarLimit', 'daily limit', 0, 1000000),
      runsPerRenewal: whole('runsPerRenewal', 'run cycles per renewal', 0, 3650),
      active: t.active !== false,
    };
  }
  return out;
}

/** Throws ValidationError unless cfg is a complete, safe settings object. Returns a normalised copy. */
export function validateSettings(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new ValidationError('Settings must be an object');
  const out = {};

  let price;
  try { price = toUnits(cfg.membershipPrice); } catch { throw new ValidationError('membershipPrice must be a number'); }
  if (price <= 0n) throw new ValidationError('membershipPrice must be greater than 0');
  out.membershipPrice = fromUnits(price);

  for (const key of ['membershipDays', 'runCyclesPerMembership']) {
    const n = cfg[key];
    if (!Number.isInteger(n) || n < 0 || n > 3650) throw new ValidationError(`${key} must be a whole number between 0 and 3650`);
    out[key] = n;
  }
  if (out.membershipDays === 0) throw new ValidationError('membershipDays must be at least 1');

  out.requireActiveMembership = cfg.requireActiveMembership !== false;
  // A lapsed sponsor's share rolls up to the nearest active upline instead of staying with the platform. Off unless set.
  out.rollupCommission = cfg.rollupCommission === true;

  if (!Array.isArray(cfg.commissionLevels)) throw new ValidationError('commissionLevels must be a list');
  if (cfg.commissionLevels.length > MAX_LEVELS) throw new ValidationError(`At most ${MAX_LEVELS} commission levels`);
  let total = 0n;
  out.commissionLevels = cfg.commissionLevels.map((lvl, i) => {
    const gen = i + 1;
    if (!lvl || !['percent', 'fixed'].includes(lvl.type)) throw new ValidationError(`Gen ${gen}: type must be "percent" or "fixed"`);
    let v;
    try { v = toUnits(lvl.value); } catch { throw new ValidationError(`Gen ${gen}: value must be a number`); }
    if (v < 0n) throw new ValidationError(`Gen ${gen}: value cannot be negative`);
    if (lvl.type === 'percent' && v > toUnits('100')) throw new ValidationError(`Gen ${gen}: percent cannot exceed 100`);
    const norm = { type: lvl.type, value: fromUnits(v) };
    total += levelAmount(norm, price);
    return norm;
  });

  // The guard that matters most: one typo must never let the system pay out more than it collected.
  if (total > price) {
    throw new ValidationError(
      `Total commission (${fromUnits(total)} USDT) exceeds the membership price (${fromUnits(price)} USDT)`,
    );
  }

  const w = { ...SETTING_DEFAULTS, ...cfg };
  out.maintenanceMode = w.maintenanceMode === true;
  out.maintenanceMessage = String(w.maintenanceMessage ?? '').trim().slice(0, 300) || SETTING_DEFAULTS.maintenanceMessage;
  out.referralRequired = w.referralRequired === true;
  const sponsor = String(w.defaultSponsor ?? '').trim();
  if (sponsor && !/^[A-Za-z0-9_]{3,20}$/.test(sponsor)) throw new ValidationError('The default sponsor must be a username (3–20 letters, numbers and _) or empty');
  out.defaultSponsor = sponsor;
  out.legacyAutoClaim = w.legacyAutoClaim !== false;
  out.legacyAutoClaimUnverified = w.legacyAutoClaimUnverified !== false;
  out.legacyStepAtSignup = w.legacyStepAtSignup !== false;
  out.oldTeamVisible = w.oldTeamVisible !== false;
  const freeDays = Number(w.legacyFreeMembershipDays);
  if (!Number.isInteger(freeDays) || freeDays < 0 || freeDays > 365) throw new ValidationError('Free membership for old Silver and Gold accounts must be a whole number of days from 0 to 365');
  out.legacyFreeMembershipDays = freeDays;
  out.withdrawalsEnabled = w.withdrawalsEnabled === true;
  out.freeTierWithdrawals = w.freeTierWithdrawals !== false;
  out.transfersEnabled = w.transfersEnabled === true;
  for (const key of ['minTransferUsdt', 'dailyTransferUsdt', 'minTransferAlli', 'dailyTransferAlli']) {
    let v;
    try { v = toUnits(w[key]); } catch { throw new ValidationError(`${key} must be a number`); }
    if (v < 0n) throw new ValidationError(`${key} cannot be negative`);
    out[key] = fromUnits(v);
  }
  if (toUnits(out.minTransferUsdt) <= 0n) throw new ValidationError('The minimum USDT transfer must be more than 0');
  if (toUnits(out.minTransferAlli) <= 0n) throw new ValidationError('The minimum ALLI transfer must be more than 0');
  out.alliWithdrawalsEnabled = w.alliWithdrawalsEnabled === true;
  out.alliAutoWithdraw = w.alliAutoWithdraw === true;
  for (const key of ['minAlliWithdrawal', 'alliWithdrawalFee', 'dailyAlliWithdrawalLimit']) {
    let v;
    try { v = toUnits(w[key]); } catch { throw new ValidationError(`${key} must be a number`); }
    if (v < 0n) throw new ValidationError(`${key} cannot be negative`);
    out[key] = fromUnits(v);
  }
  if (toUnits(out.alliWithdrawalFee) >= toUnits(out.minAlliWithdrawal) && toUnits(out.minAlliWithdrawal) > 0n) {
    throw new ValidationError('The ALLI withdrawal fee must be less than the ALLI minimum withdrawal');
  }
  let alertBnb;
  try { alertBnb = toUnits(w.hotWalletAlertBnb); } catch { throw new ValidationError('The BNB alert threshold must be a number'); }
  if (alertBnb < 0n || alertBnb > toUnits('1000')) throw new ValidationError('The BNB alert threshold must be between 0 and 1000');
  out.hotWalletAlertBnb = fromUnits(alertBnb);
  for (const key of ['minWithdrawal', 'withdrawalFee', 'dailyWithdrawalLimit', 'autoApproveBelow']) {
    let v;
    try { v = toUnits(w[key]); } catch { throw new ValidationError(`${key} must be a number`); }
    if (v < 0n) throw new ValidationError(`${key} cannot be negative`);
    out[key] = fromUnits(v);
  }
  let runPrice;
  try { runPrice = toUnits(w.extraRunPrice); } catch { throw new ValidationError('extraRunPrice must be a number'); }
  if (runPrice < 0n) throw new ValidationError('extraRunPrice cannot be negative');
  out.extraRunPrice = fromUnits(runPrice);
  if (!Number.isInteger(w.extraRunMaxPerMonth) || w.extraRunMaxPerMonth < 0 || w.extraRunMaxPerMonth > 100000) {
    throw new ValidationError('extraRunMaxPerMonth must be a whole number from 0 to 100000');
  }
  out.extraRunMaxPerMonth = w.extraRunMaxPerMonth;
  out.extraRunCommission = w.extraRunCommission !== false;
  if (!Number.isInteger(w.signupRunCycles) || w.signupRunCycles < 0 || w.signupRunCycles > 3650) {
    throw new ValidationError('signupRunCycles must be a whole number from 0 to 3650');
  }
  out.signupRunCycles = w.signupRunCycles;
  if (!Number.isInteger(w.maxRunCycleAdjustment) || w.maxRunCycleAdjustment < 1 || w.maxRunCycleAdjustment > 100000) {
    throw new ValidationError('maxRunCycleAdjustment must be a whole number from 1 to 100000');
  }
  out.maxRunCycleAdjustment = w.maxRunCycleAdjustment;
  let starValue;
  try { starValue = toUnits(w.starValue); } catch { throw new ValidationError('starValue must be a number'); }
  if (starValue < 0n || starValue > toUnits('1000000')) throw new ValidationError('starValue must be between 0 and 1000000');
  out.starValue = fromUnits(starValue);
  if (!Number.isInteger(w.maxStarAdjustment) || w.maxStarAdjustment < 1 || w.maxStarAdjustment > 100000) {
    throw new ValidationError('maxStarAdjustment must be a whole number from 1 to 100000');
  }
  out.maxStarAdjustment = w.maxStarAdjustment;
  out.webTestRun = w.webTestRun !== false;
  const seasonMode = String(w.siteSeason ?? 'auto');
  if (!['auto', 'off', ...SEASON_IDS].includes(seasonMode)) throw new ValidationError(`siteSeason must be auto, off or one of: ${SEASON_IDS.join(', ')}`);
  out.siteSeason = seasonMode;
  const until = String(w.siteSeasonUntil ?? '').trim();
  if (until && !(/^\d{4}-\d{2}-\d{2}$/.test(until) && !Number.isNaN(Date.parse(`${until}T00:00:00Z`)))) throw new ValidationError('siteSeasonUntil must be a date (YYYY-MM-DD) or empty');
  out.siteSeasonUntil = SEASON_IDS.includes(seasonMode) ? until : '';
  const off = Array.isArray(w.siteSeasonsOff) ? w.siteSeasonsOff : [];
  if (off.some((id) => !SEASON_IDS.includes(id))) throw new ValidationError(`siteSeasonsOff may only list: ${SEASON_IDS.join(', ')}`);
  out.siteSeasonsOff = SEASON_IDS.filter((id) => off.includes(id));
  try {
    out.siteSeasonDates = cleanSeasonDates(w.siteSeasonDates ?? {});
    out.siteSeasonMessages = cleanSeasonMessages(w.siteSeasonMessages ?? {});
  } catch (e) {
    throw new ValidationError(`Seasonal theme: ${e.message}`);
  }
  out.shoeTiers = validateShoeTiers(w.shoeTiers);
  if (!Number.isInteger(w.goldDirectReferrals) || w.goldDirectReferrals < 1 || w.goldDirectReferrals > 1000) {
    throw new ValidationError('Gold needs a whole number of direct referrals from 1 to 1000');
  }
  out.goldDirectReferrals = w.goldDirectReferrals;
  if (!Number.isInteger(w.maxStepsPerMinute) || (w.maxStepsPerMinute !== 0 && (w.maxStepsPerMinute < 60 || w.maxStepsPerMinute > 1000))) {
    throw new ValidationError('maxStepsPerMinute must be 0 (no limit) or a whole number from 60 to 1000');
  }
  out.maxStepsPerMinute = w.maxStepsPerMinute;
  let alliPrice;
  try { alliPrice = toUnits(w.alliPriceUsdt); } catch { throw new ValidationError('The ALLI price must be a number'); }
  if (alliPrice < 0n || alliPrice > toUnits('1000000')) throw new ValidationError('The ALLI price must be between 0 and 1000000 USDT');
  out.alliPriceUsdt = fromUnits(alliPrice);
  out.swapEnabled = w.swapEnabled === true;
  if (!Number.isInteger(w.swapMinStars) || w.swapMinStars < 1 || w.swapMinStars > 1000000) {
    throw new ValidationError('The minimum swap must be a whole number of stars from 1 to 1000000');
  }
  out.swapMinStars = w.swapMinStars;
  if (out.swapEnabled && (alliPrice === 0n || starValue === 0n)) {
    throw new ValidationError('Set the ALLI price and the star value before switching the swap on');
  }
  validateGarden(w, out);
  // Same guard as memberships: percent levels on extra runs must never total more than 100%.
  const percentTotal = out.commissionLevels.filter((l) => l.type === 'percent').reduce((a, l) => a + toUnits(l.value), 0n);
  if (out.extraRunCommission && percentTotal > toUnits('100')) {
    throw new ValidationError('Percent commission levels total more than 100%, which extra-run purchases would pay out');
  }

  if (toUnits(out.withdrawalFee) >= toUnits(out.minWithdrawal)) {
    throw new ValidationError('withdrawalFee must be smaller than minWithdrawal, or users could receive nothing');
  }
  return out;
}

export const GARDEN_POOLS = Object.freeze(['members', 'public', 'investors', 'owner', 'usdt']);
/** What a pool's seeds can be bought with. */
export const GARDEN_SEED_CURRENCIES = Object.freeze(['ALLI', 'USDT']);
export const GARDEN_POOL_NAMES = Object.freeze({
  members: 'OTC stakers (Apple)', public: 'ALLI RUN members (Orange)', investors: 'Investors (Mango)', owner: 'Owner (Diamond)', usdt: 'USDT tree (Cherry)',
});

/**
 * The five pools, each filled from the defaults where the saved settings have nothing (or the earlier two-tree shape,
 * which is ignored).
 */
export function gardenPoolsOf(cfg) {
  const saved = cfg?.gardenPools ?? {};
  const out = {};
  for (const key of GARDEN_POOLS) out[key] = { ...SETTING_DEFAULTS.gardenPools[key], ...(saved[key] ?? {}) };
  return out;
}

/** The Garden keys, checked and copied onto `out`. */
function validateGarden(w, out) {
  out.gardenEnabled = w.gardenEnabled === true;
  const pools = gardenPoolsOf(w);
  let total = 0n;
  const pct = (v, what) => {
    let u;
    try { u = toUnits(v); } catch { throw new ValidationError(`${what} must be a number`); }
    if (u < 0n || u > toUnits('100')) throw new ValidationError(`${what} must be between 0 and 100 percent`);
    total += u;
    return fromUnits(u);
  };
  out.gardenPools = {};
  for (const key of GARDEN_POOLS) {
    const p = pools[key];
    const name = GARDEN_POOL_NAMES[key];
    let seed;
    try { seed = toUnits(p.seedSize); } catch { throw new ValidationError(`${name}: the seed size must be a number`); }
    if (seed <= 0n) throw new ValidationError(`${name}: the seed size must be more than 0`);
    if (!Number.isInteger(p.capSeeds) || p.capSeeds < 1 || p.capSeeds > 1_000_000_000) {
      throw new ValidationError(`${name}: the pool size must be a whole number of seeds from 1 to 1,000,000,000`);
    }
    if (!GARDEN_SEED_CURRENCIES.includes(p.seedCurrency)) throw new ValidationError(`${name}: the seed currency must be ALLI or USDT`);
    if (!GARDEN_SEED_CURRENCIES.includes(p.returnCurrency)) throw new ValidationError(`${name}: the withdrawal currency must be ALLI or USDT`);
    let returnSize = '';
    if (String(p.returnSize ?? '').trim() !== '') {
      let r;
      try { r = toUnits(p.returnSize); } catch { throw new ValidationError(`${name}: the withdrawal per seed must be a number, or blank`); }
      if (r <= 0n) throw new ValidationError(`${name}: the withdrawal per seed must be more than 0, or blank`);
      returnSize = fromUnits(r);
    }
    out.gardenPools[key] = {
      active: p.active === true, pctOfSale: pct(p.pctOfSale, `${name}: the share of each sale`), seedSize: fromUnits(seed), seedCurrency: p.seedCurrency, returnSize, returnCurrency: p.returnCurrency, capSeeds: p.capSeeds,
      memberStaking: p.memberStaking === true, whitelistOnly: p.whitelistOnly === true, requireMembership: p.requireMembership === true,
    };
  }
  let fee;
  try { fee = toUnits(w.gardenCollectAllFeeAlli ?? '0'); } catch { throw new ValidationError('The collect-all fee must be a number of ALLI'); }
  if (fee < 0n || fee > toUnits('1000000000')) throw new ValidationError('The collect-all fee must be between 0 and 1,000,000,000 ALLI');
  out.gardenCollectAllFeeAlli = fromUnits(fee);
  out.gardenBuybackPct = pct(w.gardenBuybackPct, 'The buyback share');
  out.gardenTeamPct = pct(w.gardenTeamPct, 'The team share');
  if (total > toUnits('100')) throw new ValidationError('The Garden pools, buyback and team add up to more than 100% of a sale');

  if (!Number.isInteger(w.gardenLockMonths) || w.gardenLockMonths < 1 || w.gardenLockMonths > 60) {
    throw new ValidationError('The Garden lock must be a whole number of months from 1 to 60');
  }
  out.gardenLockMonths = w.gardenLockMonths;
  const dec = w.gardenRewardDecimals ?? 6;
  if (!Number.isInteger(dec) || dec < 1 || dec > 18) throw new ValidationError('Reward decimals must be a whole number from 1 to 18');
  out.gardenRewardDecimals = dec;
  out.gardenPlantApproval = w.gardenPlantApproval !== false;
  out.gardenReferralVisible = w.gardenReferralVisible !== false;
  out.gardenOwnerView = w.gardenOwnerView === 'tree' ? 'tree' : 'report';

  const gc = w.gardenCommission ?? {};
  if (!Array.isArray(gc.levels)) throw new ValidationError('Garden commission levels must be a list');
  if (gc.levels.length > MAX_LEVELS) throw new ValidationError(`At most ${MAX_LEVELS} Garden commission levels`);
  let percent = 0n;
  let fixed = 0n;
  const levels = gc.levels.map((lvl, i) => {
    const gen = i + 1;
    if (!lvl || !['percent', 'fixed'].includes(lvl.type)) throw new ValidationError(`Garden gen ${gen}: type must be "percent" or "fixed"`);
    let v;
    try { v = toUnits(lvl.value); } catch { throw new ValidationError(`Garden gen ${gen}: value must be a number`); }
    if (v < 0n) throw new ValidationError(`Garden gen ${gen}: value cannot be negative`);
    if (lvl.type === 'percent') { if (v > toUnits('100')) throw new ValidationError(`Garden gen ${gen}: percent cannot exceed 100`); percent += v; } else fixed += v;
    return { type: lvl.type, value: fromUnits(v) };
  });
  if (percent > toUnits('100')) throw new ValidationError('Garden commission percent levels total more than 100%');
  // Fixed levels are USDT per seed, paid only on seeds bought with USDT: no such seed may cost less than they pay out.
  for (const key of GARDEN_POOLS) {
    const p = out.gardenPools[key];
    if (p.seedCurrency === 'USDT' && fixed > toUnits(p.seedSize)) {
      throw new ValidationError(`Garden fixed commission (${fromUnits(fixed)}) exceeds the seed price of ${GARDEN_POOL_NAMES[key]} (${p.seedSize} USDT)`);
    }
  }
  out.gardenCommission = { levels, requireActiveMembership: gc.requireActiveMembership !== false, onStaffPlantings: gc.onStaffPlantings === true };
}

export async function saveSettings(db, { config, actorId, note = null, ip = null }) {
  const normalised = validateSettings(config);
  const before = await currentSettings(db);
  const [res] = await db.query(
    'INSERT INTO config_versions (config, created_by, note) VALUES (?, ?, ?)',
    [JSON.stringify(normalised), actorId, note],
  );
  await audit(db, {
    actorId, ip, action: 'settings.update',
    details: { versionId: res.insertId, before: before.config, after: normalised, note },
  });
  return { id: res.insertId, config: normalised };
}

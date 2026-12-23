import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSettings, gardenPoolsOf } from '../src/services/settings.js';

const base = { membershipPrice: '25', membershipDays: 30, runCyclesPerMembership: 1, commissionLevels: [] };

test('the Garden starts with the client\'s split: 4 / 4 / 4 / 12 % to the pools, 20 % buyback, 6 % team, a 3-month lock', () => {
  const out = validateSettings(base);
  assert.deepEqual(Object.fromEntries(Object.entries(out.gardenPools).map(([k, p]) => [k, p.pctOfSale])), { members: '4', public: '4', investors: '4', owner: '12', usdt: '0' });
  assert.equal(out.gardenPools.members.seedSize, '1000000');
  assert.equal(out.gardenPools.members.capSeeds, 1000); // 1,000 seeds of 1,000,000 ALLI = 1,000,000,000 ALLI
  assert.equal(out.gardenBuybackPct, '20');
  assert.equal(out.gardenTeamPct, '6');
  assert.equal(out.gardenLockMonths, 3);
  assert.equal(out.gardenEnabled, false);
});

test('saved settings from the two-tree Garden are ignored, and each pool keeps its own defaults', () => {
  const pools = gardenPoolsOf({ gardenPools: { mango: { active: true }, cherry: { active: true }, owner: { pctOfSale: '10' } } });
  assert.deepEqual(Object.keys(pools), ['members', 'public', 'investors', 'owner', 'usdt']);
  assert.equal(pools.owner.pctOfSale, '10');
  assert.equal(pools.owner.capSeeds, 1000);
});

test('Garden settings that make no sense are refused', () => {
  const pools = (patch) => ({ ...base, gardenPools: { owner: { pctOfSale: '12', seedSize: '1000000', capSeeds: 1000, ...patch } } });
  assert.throws(() => validateSettings(pools({ pctOfSale: '101' })), /between 0 and 100/);
  assert.throws(() => validateSettings(pools({ seedSize: '0' })), /seed size must be more than 0/);
  assert.throws(() => validateSettings(pools({ capSeeds: 0 })), /pool size/);
  assert.throws(() => validateSettings({ ...base, gardenBuybackPct: '80' }), /more than 100%/);
  assert.throws(() => validateSettings({ ...base, gardenLockMonths: 0 }), /months/);
  assert.throws(() => validateSettings({ ...base, gardenCommission: { levels: [{ type: 'fixed', value: '101' }] } }), /seed price/);
});

test('the owners pool is a dividend report by default and can be shown as the Diamond tree', () => {
  assert.equal(validateSettings(base).gardenOwnerView, 'report');
  assert.equal(validateSettings({ ...base, gardenOwnerView: 'tree' }).gardenOwnerView, 'tree');
  assert.equal(validateSettings({ ...base, gardenOwnerView: 'nonsense' }).gardenOwnerView, 'report');
});

test('the Garden referral program shows by default and the switch is kept', () => {
  assert.equal(validateSettings(base).gardenReferralVisible, true);
  assert.equal(validateSettings({ ...base, gardenReferralVisible: false }).gardenReferralVisible, false);
});

test('reward decimals: 6 by default, staff choose 1 to 18, anything else is refused', () => {
  assert.equal(validateSettings(base).gardenRewardDecimals, 6);
  assert.equal(validateSettings({ ...base, gardenRewardDecimals: 10 }).gardenRewardDecimals, 10);
  for (const bad of [0, 19, 2.5, '8']) assert.throws(() => validateSettings({ ...base, gardenRewardDecimals: bad }), /Reward decimals/);
});

test('each pool sells its seeds for ALLI or USDT: ALLI but for the USDT tree at the start, and staff can change any of them', () => {
  const currencies = (cfg) => Object.fromEntries(Object.entries(validateSettings(cfg).gardenPools).map(([k, p]) => [k, p.seedCurrency]));
  assert.deepEqual(currencies(base), { members: 'ALLI', public: 'ALLI', investors: 'ALLI', owner: 'ALLI', usdt: 'USDT' });
  // Settings saved before the choice existed keep what each pool did.
  assert.equal(currencies({ ...base, gardenPools: { usdt: { seedSize: '50' }, members: { seedSize: '10' } } }).usdt, 'USDT');
  assert.deepEqual(currencies({ ...base, gardenPools: { members: { seedCurrency: 'USDT', seedSize: '50' }, usdt: { seedCurrency: 'ALLI', seedSize: '1000000' } } }),
    { members: 'USDT', public: 'ALLI', investors: 'ALLI', owner: 'ALLI', usdt: 'ALLI' });
  for (const bad of ['BNB', 'usdt', '', null]) assert.throws(() => validateSettings({ ...base, gardenPools: { public: { seedCurrency: bad } } }), /ALLI or USDT/);
});

test('fixed Garden commission may not exceed the seed price of any pool that sells seeds for USDT', () => {
  const cfg = (gardenPools) => ({ ...base, gardenPools, gardenCommission: { levels: [{ type: 'fixed', value: '60' }] } });
  assert.doesNotThrow(() => validateSettings(cfg({})));
  assert.throws(() => validateSettings(cfg({ public: { seedCurrency: 'USDT', seedSize: '50' } })), /seed price of ALLI RUN members/);
  assert.doesNotThrow(() => validateSettings(cfg({ usdt: { seedCurrency: 'ALLI', seedSize: '50' } })));
});

test('what a seed comes out as: ALLI and the worth of what was paid unless staff fix an amount', () => {
  const pool = (patch) => validateSettings({ ...base, gardenPools: { public: patch } }).gardenPools.public;
  assert.deepEqual([pool({}).returnSize, pool({}).returnCurrency], ['', 'ALLI']);
  const p = pool({ seedCurrency: 'USDT', seedSize: '50', returnSize: ' 500000 ', returnCurrency: 'ALLI' });
  assert.deepEqual([p.returnSize, p.returnCurrency], ['500000', 'ALLI']);
  for (const bad of ['0', '-1', 'lots']) assert.throws(() => pool({ returnSize: bad }), /withdrawal per seed/);
  assert.throws(() => pool({ returnCurrency: 'BNB' }), /withdrawal currency/);
});

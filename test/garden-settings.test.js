import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSettings, SETTING_DEFAULTS } from '../src/services/settings.js';

const base = { membershipPrice: '25', membershipDays: 30, runCyclesPerMembership: 1, commissionLevels: [] };

test('Garden settings default to the owner\'s starting prices and are kept by validateSettings', () => {
  const out = validateSettings(base);
  assert.equal(out.gardenTreePrices.mango, '1000000');
  assert.equal(out.gardenTreePrices.cherry, '100');
  assert.equal(out.gardenEnabled, false);
  assert.deepEqual(out.gardenSplit, SETTING_DEFAULTS.gardenSplit);
});

test('Garden settings that make no sense are refused', () => {
  assert.throws(() => validateSettings({ ...base, gardenShare: '101' }), /between 0 and 100/);
  assert.throws(() => validateSettings({ ...base, gardenSplit: { mango: 50, cherry: 40 } }), /add up to 100/);
  assert.throws(() => validateSettings({ ...base, gardenTreePrices: { mango: '0', cherry: '100' } }), /more than 0/);
  assert.throws(() => validateSettings({ ...base, gardenLockMonths: 0 }), /months/);
  assert.throws(() => validateSettings({ ...base, gardenCommission: { levels: [{ type: 'percent', value: '60' }, { type: 'percent', value: '41' }] } }), /more than 100/);
  assert.throws(() => validateSettings({ ...base, gardenCommission: { levels: [{ type: 'fixed', value: '101' }] } }), /exceeds the Cherry price/);
});

test('A saved Garden setting survives validation', () => {
  const out = validateSettings({ ...base, gardenShare: '12.5', gardenSplit: { mango: 70, cherry: 30 }, gardenTreePrices: { mango: '2000000', cherry: '150' } });
  assert.equal(out.gardenShare, '12.5');
  assert.deepEqual(out.gardenSplit, { mango: 70, cherry: 30 });
  assert.equal(out.gardenTreePrices.mango, '2000000');
});

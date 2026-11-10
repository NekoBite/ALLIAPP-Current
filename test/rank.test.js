import test from 'node:test';
import assert from 'node:assert/strict';

import '../public/rank.js';

const { THRESHOLDS, MAX, rankForTeamSize } = globalThis.ALLI_RANK;

test('everyone starts at level 1', () => {
  assert.deepEqual(rankForTeamSize(0), { level: 1, nextAt: 1, toNext: 1, progress: 0 });
});

test('each level unlocks exactly at its threshold', () => {
  THRESHOLDS.forEach((threshold, i) => {
    assert.equal(rankForTeamSize(threshold).level, i + 1);
    if (threshold > 0) assert.equal(rankForTeamSize(threshold - 1).level, i);
  });
});

test('reports what the next level needs', () => {
  // Level 5 runs from 10 to 25: 16 is six of the fifteen in.
  assert.deepEqual(rankForTeamSize(16), { level: 5, nextAt: 25, toNext: 9, progress: 6 / 15 });
});

test('tops out at the last level', () => {
  assert.deepEqual(rankForTeamSize(500), { level: MAX, nextAt: null, toNext: 0, progress: 1 });
  assert.equal(rankForTeamSize(1e6).level, MAX);
});

test('treats nonsense as an empty team', () => {
  assert.equal(rankForTeamSize(-4).level, 1);
  assert.equal(rankForTeamSize(Number.NaN).level, 1);
  assert.equal(rankForTeamSize(2.9).level, 2);
});

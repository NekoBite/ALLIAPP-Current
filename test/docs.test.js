import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { checkDocs, idProblems, linkProblems } from '../scripts/check-docs.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the documentation agrees with the code', async () => {
  assert.deepEqual(await checkDocs(root), []);
});

test('the checker catches a duplicate and an undefined requirement ID', () => {
  const text = '- **AUTH-1** one\n- **AUTH-1** again\nSee AUTH-9 and WAL-3.\n- **WAL-3** ok\n';
  const found = idProblems(text, 'x.md').join('\n');
  assert.match(found, /AUTH-1/);
  assert.match(found, /AUTH-9/);
  assert.doesNotMatch(found, /WAL-3/);
});

test('the checker catches a broken link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-'));
  writeFileSync(join(dir, 'a.md'), '[x](nope.md) [y](https://example.com) [z](#top)');
  const problems = linkProblems(['a.md'], dir);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /nope\.md/);
});

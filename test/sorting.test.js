import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, makeUser, staffLogin } from './helpers.js';
import { orderBy } from '../src/lib/sort.js';

let t; let cookie;
const get = async (url) => {
  const r = await t.app.inject({ method: 'GET', url: `/api/admin${url}`, headers: { cookie } });
  assert.equal(r.statusCode, 200, `${url}: ${r.body}`);
  return r.json();
};
before(async () => {
  t = await setup();
  await makeUser(t, { email: 'boss@x.com' });
  ({ cookie } = await staffLogin(t, 'boss@x.com', { role: 'superadmin' }));
});
after(async () => { await t.close(); });

test('only the columns a list allows reach the query; anything else is its own order', () => {
  const cols = { a: 't.a', money: ['t.currency', 't.amount'] };
  const o = (sort) => orderBy(sort, cols, { id: 't.id', fallback: 'default' });
  assert.equal(o('a_desc'), 't.a IS NULL, t.a DESC, t.id DESC');
  assert.equal(o('money_asc'), 't.currency, t.amount IS NULL, t.amount ASC, t.id ASC');
  assert.equal(o('money_asc'), o('money_asc'), 'the column list is not used up');
  for (const bad of [undefined, null, '', 'a', 'a_up', 'b_asc', 'constructor_asc', 'a_desc; DROP TABLE users', ['a_asc', 'a_desc']]) assert.equal(o(bad), 'default', String(bad));
});

// Page function, its list, and the server's map of columns.
const LISTS = [
  ['pageMembers', '/members', 'SORT_COLUMNS', 'src/routes/admin.js'], ['pageWithdrawals', '/withdrawals', 'WITHDRAWAL_SORTS', 'src/routes/admin.js'],
  ['pageCommissions', '/commissions', 'COMMISSION_SORTS', 'src/routes/admin.js'], ['pageAudit', '/audit', 'AUDIT_SORTS', 'src/routes/admin.js'],
  ['pageErrors', '/errors', 'ERROR_SORTS', 'src/routes/admin.js'], ['pageIssues', '/issues', 'ISSUE_SORTS', 'src/services/issues.js'],
  ['pageGardenTrees', '/garden/trees', 'TREE_SORTS', 'src/services/garden.js'], ['legacyRequestsTab', '/legacy/requests', 'REQUEST_SORTS', 'src/services/legacy.js'],
  ['legacyArchiveTab', '/legacy/archive', 'ARCHIVE_SORTS', 'src/services/legacy.js'],
];
test('every column the page offers is one the server sorts by, both ways', async () => {
  const html = readFileSync('public/admin/index.html', 'utf8');
  for (const [fn, url, map, file] of LISTS) {
    const page = html.slice(html.indexOf(`async function ${fn}(`));
    const keys = [...page.slice(page.indexOf('sorter(f, ['), page.indexOf('], () =>')).matchAll(/\['(\w+)', '/g)].map((m) => m[1]);
    assert.ok(keys.length > 3, fn);
    const src = readFileSync(file, 'utf8');
    const allowed = src.slice(src.indexOf(`const ${map} = {`)).split('};')[0];
    for (const k of keys) {
      assert.match(allowed, new RegExp(`[{,\\s]${k}: `), `${fn}: ${k}`);
      for (const dir of ['asc', 'desc']) await get(`${url}?sort=${k}_${dir}`);
    }
  }
});

test('Garden trees sort across every page: amounts by currency, empty values last, no row twice', async () => {
  const users = [];
  for (const u of ['anna', 'Bo', 'cy']) users.push(await makeUser(t, { email: `${u}@x.com`, username: u }));
  for (let i = 0; i < 60; i += 1) {
    const usdt = i % 3 === 0;
    await t.db.query(
      `INSERT INTO garden_stakes (user_id, tree, trees, return_currency, alli_returned_on_sale, usdt_returned_on_sale, status, source, planted_at, lock_until)
       VALUES (?, 'public', ?, ?, ?, ?, 'active', 'self', UTC_TIMESTAMP(), ?)`,
      [users[i % 3], 1 + (i % 7), usdt ? 'USDT' : 'ALLI', usdt ? null : 1000 * ((i * 7) % 11 + 1), usdt ? 10 * (i % 5 + 1) : null, i < 5 ? null : new Date(Date.UTC(2027, 0, i))],
    );
  }
  const all = async (sort) => {
    const a = await get(`/garden/trees?sort=${sort}`); const b = await get(`/garden/trees?sort=${sort}&page=2`);
    const rows = [...a.rows, ...b.rows];
    assert.equal(new Set(rows.map((r) => r.id)).size, 60, `${sort}: every row once`);
    return rows;
  };
  const seeds = (await all('seeds_desc')).map((r) => r.trees);
  assert.deepEqual(seeds, [...seeds].sort((x, y) => y - x));
  const members = (await all('member_asc')).map((r) => r.username);
  assert.deepEqual([...new Set(members)], ['anna', 'Bo', 'cy']);
  assert.deepEqual([(await get('/garden/trees?tree=public&sort=seeds_asc')).total, (await get('/garden/trees?tree=usdt&sort=seeds_asc')).total], [60, 0], 'one tree, sorted');
  for (const dir of ['asc', 'desc']) {
    const rows = await all(`returns_${dir}`);
    assert.deepEqual([...new Set(rows.map((r) => r.return_currency))], ['ALLI', 'USDT']);
    for (const [cur, col] of [['ALLI', 'alli_returned_on_sale'], ['USDT', 'usdt_returned_on_sale']]) {
      const v = rows.filter((r) => r.return_currency === cur).map((r) => Number(r[col]));
      assert.deepEqual(v, [...v].sort((x, y) => (dir === 'asc' ? x - y : y - x)));
    }
    assert.ok((await all(`locked_${dir}`)).slice(-5).every((r) => r.lock_until === null));
  }
});

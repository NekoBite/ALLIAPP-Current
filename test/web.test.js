import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { setup } from './helpers.js';
import { buildApp, WEB_APP_DIR } from '../src/app.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t.close(); });

const get = (url, headers = {}) => t.app.inject({ method: 'GET', url, headers });
const isAppPage = (r) => r.statusCode === 200 && /text\/html/.test(r.headers['content-type']) && r.body.includes('<div id="root">')
  && r.body.includes('/_expo/static/js/web/');

test('the member site is the ALLI app: the root, every app screen and referral links get its page', async () => {
  for (const url of ['/', '/run', '/run/active', '/account/balance', '/wallet', '/r/somchai', '/sign-in?e=google_failed']) {
    const r = await get(url);
    assert.ok(isAppPage(r), `${url} serves the app`);
    assert.equal(r.headers['cache-control'], 'no-cache', `${url} is never cached, so a deploy reaches everyone`);
    assert.ok(!r.body.includes('/demo/_expo/'), `${url} is the real app, not the demo`);
  }
});

test('the app bundle is served, and cached for good because its name carries a content hash', async () => {
  const js = readdirSync(path.join(WEB_APP_DIR, '_expo', 'static', 'js', 'web')).find((f) => f.endsWith('.js'));
  const r = await get(`/_expo/static/js/web/${js}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /javascript/);
  assert.match(r.headers['cache-control'], /immutable/);
});

test('the demo lives under /demo/ on sample data, and its screens get the demo page', async () => {
  assert.equal((await get('/demo')).statusCode, 302);
  for (const url of ['/demo/', '/demo/run', '/demo/garden']) {
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.ok(r.body.includes('/demo/_expo/static/js/web/'), `${url} serves the demo build`);
  }
});

test('the previous member page stays reachable at /classic', async () => {
  const r = await get('/classic');
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.includes('Your wallet is ready'), 'it is the old single-page site');
});

test('missing files, unknown API routes and the back office keep their plain 404s', async () => {
  for (const url of ['/api/nope', '/api/me/nope', '/nope.png', '/_expo/static/js/web/missing.js', '/assets/missing.ttf', '/vendor/missing']) {
    const r = await get(url);
    assert.equal(r.statusCode, 404, url);
    assert.match(r.headers['content-type'], /json/, `${url} is not answered with the app page`);
  }
  assert.equal((await t.app.inject({ method: 'POST', url: '/run' })).statusCode, 404, 'only GET gets the page');
  assert.equal((await get('/admin/')).statusCode, 200, 'the back office still answers');
});

test('with ADMIN_HOST set, the member site is not served on the back-office host', async () => {
  const app = await buildApp({ ...t.ctx, cfg: { ...t.cfg, adminHost: 'admin.allicoin.io' } }, { logger: false });
  try {
    const on = (host, url) => app.inject({ method: 'GET', url, headers: { host } });
    assert.equal((await on('admin.allicoin.io', '/run')).statusCode, 404);
    assert.equal((await on('admin.allicoin.io', '/demo/')).statusCode, 404);
    assert.ok(isAppPage(await on('allirun.allicoin.io', '/run')));
  } finally {
    await app.close();
  }
});

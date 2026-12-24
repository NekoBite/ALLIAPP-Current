import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { sessionUser } from './services/auth.js';
import { currentSettings } from './services/settings.js';
import { publicSeason } from './services/season.js';
import { can, STAFF_ROLES } from './services/staff.js';
import { recordError, recordAppError } from './services/errorLog.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';
import { googleEnabled } from './services/google.js';
import { sessionToken } from './lib/session.js';

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
// The browser builds the member's wallet with the same ethers library the server uses, served from node_modules.
const ETHERS_DIR = path.join(ROOT_DIR, 'node_modules', 'ethers', 'dist');
// The member site is the ALLI app's web build (NekoBite/alli-app, built for this server by scripts/build-web.sh), and
// the investor demo is the same app on sample data. Both are committed build output: see web/README.md.
export const WEB_APP_DIR = path.join(ROOT_DIR, 'web', 'app');
export const WEB_DEMO_DIR = path.join(ROOT_DIR, 'web', 'demo');

/** ctx = { cfg, db, mailer } */
export async function buildApp(ctx, { logger = true } = {}) {
  const app = Fastify({ logger, trustProxy: true });
  ctx.log = app.log;
  app.decorate('ctx', ctx);
  app.decorateRequest('user', null);
  app.decorateRequest('sessionToken', null);
  app.decorateRequest('isAdminHost', false);

  await app.register(cookie);
  await app.register(rateLimit, { max: ctx.cfg.rateLimitPerMinute, timeWindow: '1 minute' });

  const adminHost = ctx.cfg.adminHost;
  const isStaff = (u) => !!u && STAFF_ROLES.includes(u.role);

  app.addHook('onRequest', async (req, reply) => {
    // With ADMIN_HOST set, the back office lives only on that host, and only the back office lives there.
    req.isAdminHost = adminHost ? req.hostname.toLowerCase() === adminHost : true;
    const url = req.url;
    const adminPath = url.startsWith('/api/admin') || url === '/admin' || url.startsWith('/admin/');
    // The back office also loads a few shared files from the site root: the rank ladder script, the logo and the rank
    // badges. Without them the member panel failed to draw on the admin host ("ALLI_RANK is not defined").
    const path = url.split('?')[0];
    const adminAsset = path === '/rank.js' || path === '/logo.svg' || /^\/img\/rank\/level-\d+\.png$/.test(path);
    if (adminHost) {
      if (adminPath && !req.isAdminHost) return reply.code(404).send({ error: 'Not found' });
      if (req.isAdminHost && url === '/') return reply.redirect('/admin/');
      if (req.isAdminHost && !adminPath && !adminAsset && !url.startsWith('/api/auth') && !url.startsWith('/api/health')) {
        return reply.code(404).send({ error: 'Not found' });
      }
    }

    // The web build's httpOnly cookie, or the native app's `Authorization: Bearer` header (src/lib/session.js).
    req.sessionToken = sessionToken(req);
    req.user = await sessionUser(ctx.db, req.sessionToken);

    // Maintenance mode closes the member API; sign-in, the back office and staff accounts stay open.
    if (url.startsWith('/api/me')) {
      const { config } = await currentSettings(ctx.db);
      if (config.maintenanceMode && !isStaff(req.user)) {
        return reply.code(503).send({ error: config.maintenanceMessage, maintenance: true });
      }
    }
  });

  app.decorate('requireUser', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in required' });
  });

  /**
   * Back-office guard. The user must be staff and hold the given permission (superadmins hold
   * all). `permission` may be 'superadmin'.
   */
  app.decorate('requireStaff', (permission = null) => async (req, reply) => {
    const u = req.user;
    if (!u) return reply.code(401).send({ error: 'Sign in required' });
    if (!isStaff(u)) return reply.code(403).send({ error: 'Not allowed' });
    if (permission === 'superadmin' ? u.role !== 'superadmin' : permission && !can(u, permission)) {
      return reply.code(403).send({ error: 'You do not have permission for this' });
    }
  });

  app.setErrorHandler(async (err, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) {
      req.log.error(err);
      // The route's pattern, not the address asked for: no ids, query strings or emails.
      const route = req.routeOptions?.url ?? req.url.split('?')[0];
      await recordError(ctx.db, { context: `${req.method} ${route}`, err, userId: req.user?.id ?? null });
    }
    return reply.code(status).send({
      error: status === 500 ? 'Something went wrong' : err.message,
      ...(status === 429 && err.retryAfter ? { retryAfter: err.retryAfter } : {}),
      // A locked password sign-in says how long the lock lasts, so the screen can offer the emailed code instead of
      // asking the member to guess again. Nothing else sets `reason`.
      ...(err.reason ? { reason: err.reason } : {}),
    });
  });

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(meRoutes, { prefix: '/api/me' });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  app.get('/api/health', async () => ({ ok: true }));
  // Errors from the member app (web and phone), for the back office's Error Logs. Public, because the app also fails
  // before sign-in, so it is limited per address and in total, and the body is capped.
  const reports = { since: 0, count: 0 };
  app.post('/api/client-errors', {
    bodyLimit: 16 * 1024,
    config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
  }, async (req, reply) => {
    if (Date.now() - reports.since > 60_000) Object.assign(reports, { since: Date.now(), count: 0 });
    reports.count += 1;
    if (reports.count <= 60) await recordAppError(ctx.db, req.body, req.user?.id ?? null);
    return reply.code(204).send();
  });
  // Numbers the public sign-up page shows. Read from the live settings so the page can never
  // advertise a price or commission rate that is not what the system actually pays.
  app.get('/api/public/info', async () => {
    const { config } = await currentSettings(ctx.db);
    return {
      membershipPrice: config.membershipPrice,
      membershipDays: config.membershipDays,
      // A membership gives the Silver shoe at least.
      runCyclesPerMembership: config.shoeTiers.silver.runsPerRenewal,
      stepsPerReward: config.shoeTiers.leather.stepsPerReward,
      signupRunCycles: config.signupRunCycles,
      starValue: config.starValue,
      commissionLevels: config.commissionLevels,
      extraRunPrice: config.extraRunPrice,
      referralRequired: config.referralRequired,
      googleEnabled: googleEnabled(ctx.cfg),
      maintenance: config.maintenanceMode,
      maintenanceMessage: config.maintenanceMode ? config.maintenanceMessage : null,
      // The seasonal theme: the mode, the themes the calendar skips, picked dates and edited texts; the app works out the date itself.
      season: publicSeason(config),
    };
  });
  // The same switch for the group's other websites: any origin may read it (it is public and holds nothing private).
  app.get('/api/public/season', async (req, reply) => {
    const { config } = await currentSettings(ctx.db);
    reply.header('access-control-allow-origin', '*').header('cache-control', 'public, max-age=300');
    return publicSeason(config);
  });
  app.get('/api/status', async () => {
    const { config } = await currentSettings(ctx.db);
    return {
      maintenance: config.maintenanceMode,
      message: config.maintenanceMode ? config.maintenanceMessage : null,
      referralRequired: config.referralRequired,
    };
  });

  // The member site is the ALLI app (web/app): every page of it is one index.html, and the app's router reads the
  // path. Referral links /r/<username> land there too. The previous member page stays at /classic for now, and the
  // demo (sample data, labelled DEMO) lives under /demo/. The back office is the single-page app in public/admin.
  await app.register(fastifyStatic, { root: ETHERS_DIR, prefix: '/vendor/ethers/', decorateReply: false });
  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });
  const hasApp = existsSync(path.join(WEB_APP_DIR, 'index.html'));
  const hasDemo = existsSync(path.join(WEB_DEMO_DIR, 'index.html'));
  if (hasApp) {
    // Every file name under _expo/ and assets/ carries a content hash (Expo's export names them so), so a
    // browser may keep them for good. scripts/build-web.sh writes .br and .gz copies of the scripts, the
    // CanvasKit wasm and the fonts; `preCompressed` sends the one the browser accepts, or the original.
    await app.register(fastifyStatic, {
      root: path.join(WEB_APP_DIR, '_expo'), prefix: '/_expo/', decorateReply: false, immutable: true, maxAge: '365d',
      preCompressed: true,
    });
    await app.register(fastifyStatic, {
      root: path.join(WEB_APP_DIR, 'assets'), prefix: '/assets/', decorateReply: false, immutable: true, maxAge: '365d',
      preCompressed: true,
    });
  }
  if (hasDemo) {
    await app.register(fastifyStatic, { root: WEB_DEMO_DIR, prefix: '/demo/', decorateReply: false, index: false, preCompressed: true });
  }

  // HTML is never cached, so a deploy reaches everyone on their next page load.
  const page = (reply, file, root) => reply.header('cache-control', 'no-cache').sendFile(file, root, { cacheControl: false });
  const appPage = (req, reply) => (hasApp ? page(reply, 'index.html', WEB_APP_DIR) : page(reply, 'classic.html', PUBLIC_DIR));
  app.get('/', appPage);
  app.get('/r/:username', appPage);
  app.get('/classic', (req, reply) => page(reply, 'classic.html', PUBLIC_DIR));
  app.get('/admin', (req, reply) => reply.redirect('/admin/'));
  app.get('/demo', (req, reply) => reply.redirect('/demo/'));
  if (hasDemo) app.get('/demo/', (req, reply) => page(reply, 'index.html', WEB_DEMO_DIR));

  // Any other page address is a screen of the app (/run, /wallet, /account/balance…) or of the demo. Files, the API and
  // the back office keep their plain 404.
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0];
    const isPage = (req.method === 'GET' || req.method === 'HEAD')
      && !path.extname(url)
      && !/^\/(api|admin|vendor|_expo|assets)(\/|$)/.test(url);
    if (isPage && url.startsWith('/demo/')) {
      if (hasDemo) return page(reply, 'index.html', WEB_DEMO_DIR);
    } else if (isPage) {
      return appPage(req, reply);
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  return app;
}

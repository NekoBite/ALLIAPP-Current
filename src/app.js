import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sessionUser } from './services/auth.js';
import { currentSettings } from './services/settings.js';
import { can, STAFF_ROLES } from './services/staff.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';
import { googleEnabled } from './services/google.js';
import { SESSION_COOKIE } from './constants.js';

const ROOT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
// The browser builds the member's wallet with the same ethers library the server uses, served from node_modules.
const ETHERS_DIR = path.join(ROOT_DIR, 'node_modules', 'ethers', 'dist');

/** ctx = { cfg, db, mailer } */
export async function buildApp(ctx, { logger = true } = {}) {
  const app = Fastify({ logger, trustProxy: true });
  ctx.log = app.log;
  app.decorate('ctx', ctx);
  app.decorateRequest('user', null);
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
    if (adminHost) {
      if (adminPath && !req.isAdminHost) return reply.code(404).send({ error: 'Not found' });
      if (req.isAdminHost && url === '/') return reply.redirect('/admin/');
      if (req.isAdminHost && !adminPath && !url.startsWith('/api/auth') && !url.startsWith('/api/health')) {
        return reply.code(404).send({ error: 'Not found' });
      }
    }

    req.user = await sessionUser(ctx.db, req.cookies[SESSION_COOKIE]);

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

  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    reply.code(status).send({
      error: status === 500 ? 'Something went wrong' : err.message,
      ...(status === 429 && err.retryAfter ? { retryAfter: err.retryAfter } : {}),
    });
  });

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(meRoutes, { prefix: '/api/me' });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  app.get('/api/health', async () => ({ ok: true }));
  // Numbers the public sign-up page shows. Read from the live settings so the page can never
  // advertise a price or commission rate that is not what the system actually pays.
  app.get('/api/public/info', async () => {
    const { config } = await currentSettings(ctx.db);
    return {
      membershipPrice: config.membershipPrice,
      membershipDays: config.membershipDays,
      runCyclesPerMembership: config.runCyclesPerMembership,
      signupRunCycles: config.signupRunCycles,
      starValue: config.starValue,
      commissionLevels: config.commissionLevels,
      extraRunPrice: config.extraRunPrice,
      referralRequired: config.referralRequired,
      googleEnabled: googleEnabled(ctx.cfg),
      maintenance: config.maintenanceMode,
      maintenanceMessage: config.maintenanceMode ? config.maintenanceMessage : null,
    };
  });
  app.get('/api/status', async () => {
    const { config } = await currentSettings(ctx.db);
    return {
      maintenance: config.maintenanceMode,
      message: config.maintenanceMode ? config.maintenanceMessage : null,
      referralRequired: config.referralRequired,
    };
  });

  // Member web UI (the webview); referral links /r/<username> land on the same page.
  // The back office is the single-page app in public/admin, served under /admin/.
  await app.register(fastifyStatic, { root: ETHERS_DIR, prefix: '/vendor/ethers/', decorateReply: false });
  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });
  app.get('/r/:username', (req, reply) => reply.sendFile('index.html'));
  app.get('/admin', (req, reply) => reply.redirect('/admin/'));

  return app;
}

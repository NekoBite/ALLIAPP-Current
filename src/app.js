import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sessionUser } from './services/auth.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';

import { SESSION_COOKIE, ROLE_RANK } from './constants.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** ctx = { cfg, db, mailer } */
export async function buildApp(ctx, { logger = true } = {}) {
  const app = Fastify({ logger, trustProxy: true });
  ctx.log = app.log;
  app.decorate('ctx', ctx);
  app.decorateRequest('user', null);

  await app.register(cookie);
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });

  app.addHook('onRequest', async (req) => {
    req.user = await sessionUser(ctx.db, req.cookies[SESSION_COOKIE]);
  });

  app.decorate('requireUser', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in required' });
  });
  app.decorate('requireRole', (minRole) => async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in required' });
    if ((ROLE_RANK[req.user.role] ?? 0) < ROLE_RANK[minRole]) return reply.code(403).send({ error: 'Not allowed' });
  });

  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error(err);
    reply.code(status).send({ error: status === 500 ? 'Something went wrong' : err.message });
  });

  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(meRoutes, { prefix: '/api/me' });
  await app.register(adminRoutes, { prefix: '/api/admin' });
  app.get('/api/health', async () => ({ ok: true }));

  // Web UI (the webview). Referral links /r/<username> land on the same page.
  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });
  app.get('/r/:username', (req, reply) => reply.sendFile('index.html'));

  return app;
}

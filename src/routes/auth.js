import { requestLoginCode, verifyLoginCode, endSession } from '../services/auth.js';
import { SESSION_COOKIE } from '../constants.js';
import { audit } from '../services/audit.js';
import { STAFF_ROLES } from '../services/staff.js';

export default async function authRoutes(app) {
  const { ctx } = app;
  const strict = { config: { rateLimit: { max: ctx.cfg.authRateLimit, timeWindow: '10 minutes' } } };

  app.post('/request-code', strict, async (req) => {
    await requestLoginCode(ctx, req.body?.email);
    return { ok: true };
  });

  app.post('/verify', strict, async (req, reply) => {
    const { token, user, created } = await verifyLoginCode(ctx, {
      email: req.body?.email, code: req.body?.code, ref: req.body?.ref,
    });
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/', httpOnly: true, sameSite: 'lax', secure: ctx.cfg.isProd,
      maxAge: ctx.cfg.sessionDays * 86_400,
    });
    if (STAFF_ROLES.includes(user.role)) await audit(ctx.db, { actorId: user.id, ip: req.ip, action: 'staff.signin' });
    return { ok: true, created, needsUsername: !user.username };
  });

  app.post('/logout', async (req, reply) => {
    await endSession(ctx.db, req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

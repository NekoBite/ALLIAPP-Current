import { requestLoginCode, verifyLoginCode, passwordLogin, endSession, usesPassword } from '../services/auth.js';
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

  const startSession = (reply, token) => reply.setCookie(SESSION_COOKIE, token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: ctx.cfg.isProd,
    maxAge: ctx.cfg.sessionDays * 86_400,
  });

  // Emailed code: sign-up, "forgot password", and staff sign-in.
  app.post('/verify', strict, async (req, reply) => {
    const { token, user, created } = await verifyLoginCode(ctx, {
      email: req.body?.email, code: req.body?.code, ref: req.body?.ref,
    });
    startSession(reply, token);
    if (STAFF_ROLES.includes(user.role)) await audit(ctx.db, { actorId: user.id, ip: req.ip, action: 'staff.signin' });
    return { ok: true, created, needsUsername: !user.username, needsPassword: usesPassword(user) && !user.password_hash };
  });

  // Email and password: how members sign in after the first time.
  app.post('/login', strict, async (req, reply) => {
    const result = await passwordLogin(ctx, { email: req.body?.email, password: req.body?.password });
    // No password yet: a code has been emailed. Nothing is signed in until the member has the code and sets one.
    if (result.needsPassword) return { ok: true, needsPassword: true };
    startSession(reply, result.token);
    return { ok: true, needsUsername: !result.user.username };
  });

  app.post('/logout', async (req, reply) => {
    await endSession(ctx.db, req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

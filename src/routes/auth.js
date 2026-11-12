import { timingSafeEqual } from 'node:crypto';
import { requestLoginCode, startSignIn, verifyLoginCode, passwordLogin, setPassword, googleSignIn, endSession } from '../services/auth.js';
import { googleEnabled, startGoogle, finishGoogle } from '../services/google.js';
import { SESSION_COOKIE } from '../constants.js';
import { audit } from '../services/audit.js';
import { STAFF_ROLES } from '../services/staff.js';

const GOOGLE_COOKIE = 'g_oauth';
const REF_RE = /^[A-Za-z0-9_]{3,20}$/;
// What the sign-in page says when Google sign-in did not complete (the page reads ?e=<key>).
const GOOGLE_FAIL = { staff: 'staff', suspended: 'suspended', invite: 'invite', linked: 'linked' };

export default async function authRoutes(app) {
  const { ctx } = app;
  const strict = { config: { rateLimit: { max: ctx.cfg.authRateLimit, timeWindow: '10 minutes' } } };

  // Step 1 of sign-in: which screen comes next, the password or the emailed code.
  app.post('/start', strict, async (req) => ({ ok: true, ...(await startSignIn(ctx, req.body?.email)) }));

  app.post('/request-code', strict, async (req) => {
    return { ok: true, ...(await requestLoginCode(ctx, req.body?.email)) };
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
    return { ok: true, created, needsUsername: !user.username, needsPassword: !user.password_hash };
  });

  // Email and password: how members with a password sign in.
  const loginLimit = { config: { rateLimit: { max: ctx.cfg.passwordRateLimit, timeWindow: '10 minutes' } } };
  app.post('/login', loginLimit, async (req, reply) => {
    const result = await passwordLogin(ctx, { email: req.body?.email, password: req.body?.password });
    startSession(reply, result.token);
    if (STAFF_ROLES.includes(result.user.role)) await audit(ctx.db, { actorId: result.user.id, ip: req.ip, action: 'staff.signin', details: { method: 'password' } });
    return { ok: true, needsUsername: !result.user.username };
  });

  // Set or change the password. Also here (not only under /api/me) because the back office host serves only /api/auth.
  app.put('/password', { ...strict, preHandler: app.requireUser }, async (req) => {
    await setPassword(ctx, req.user, req.cookies[SESSION_COOKIE], req.body?.password);
    return { ok: true };
  });

  // ---- Continue with Google (authorization code flow with PKCE) ----
  const publicHost = new URL(ctx.cfg.publicUrl).hostname.toLowerCase();
  const back = (reply, key) => reply.redirect(`/?e=${key}#login`);

  app.get('/google', strict, async (req, reply) => {
    if (!googleEnabled(ctx.cfg)) return back(reply, 'google_off');
    const ref = REF_RE.test(String(req.query?.ref ?? '')) ? req.query.ref : '';
    // The state cookie must be set on the host Google will return to, so start there.
    if (req.hostname.toLowerCase() !== publicHost) {
      return reply.redirect(`${ctx.cfg.publicUrl.replace(/\/$/, '')}/api/auth/google${ref ? `?ref=${ref}` : ''}`);
    }
    const { url, state, verifier } = startGoogle(ctx.cfg);
    reply.setCookie(GOOGLE_COOKIE, `${state}.${verifier}.${ref}`, {
      path: '/api/auth/google', httpOnly: true, sameSite: 'lax', secure: ctx.cfg.isProd, maxAge: 600,
    });
    return reply.redirect(url);
  });

  app.get('/google/callback', strict, async (req, reply) => {
    const [state = '', verifier = '', ref = ''] = String(req.cookies[GOOGLE_COOKIE] ?? '').split('.');
    reply.clearCookie(GOOGLE_COOKIE, { path: '/api/auth/google' });
    const { code, state: returned, error } = req.query ?? {};
    const sameState = state && typeof returned === 'string' && returned.length === state.length
      && timingSafeEqual(Buffer.from(returned), Buffer.from(state));
    if (error) return back(reply, 'google_cancelled');
    if (!googleEnabled(ctx.cfg) || !sameState || !verifier || typeof code !== 'string') return back(reply, 'google_failed');
    try {
      const identity = await finishGoogle(ctx, { code, verifier });
      const { token } = await googleSignIn(ctx, identity, REF_RE.test(ref) ? ref : null);
      startSession(reply, token);
      return reply.redirect('/');
    } catch (err) {
      if (GOOGLE_FAIL[err.reason]) return back(reply, GOOGLE_FAIL[err.reason]);
      req.log.warn({ err: err.message }, 'google sign-in failed');
      return back(reply, 'google_failed');
    }
  });

  app.post('/logout', async (req, reply) => {
    await endSession(ctx.db, req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

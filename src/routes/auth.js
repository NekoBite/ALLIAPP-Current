import { timingSafeEqual } from 'node:crypto';
import { requestLoginCode, startSignIn, verifyLoginCode, passwordLogin, setPassword, googleSignIn, endSession } from '../services/auth.js';
import { googleEnabled, startGoogle, finishGoogle } from '../services/google.js';
import { SESSION_COOKIE, APP_RETURN_URL } from '../constants.js';
import { isAppClient } from '../lib/session.js';
import { CHALLENGE_RE, issueAppCode, exchangeAppCode } from '../services/appAuth.js';
import { audit } from '../services/audit.js';
import { STAFF_ROLES } from '../services/staff.js';
import { recordError } from '../services/errorLog.js';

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

  /**
   * Hands a new session to the client. The web build gets the httpOnly cookie and never sees the token. The native app
   * (`X-Alli-Client: app`) gets the token in the response body instead, keeps it in the phone's keychain, and sends it
   * back as `Authorization: Bearer`. Returns what to merge into the response body.
   */
  const startSession = (req, reply, token) => {
    if (isAppClient(req)) return { token };
    reply.setCookie(SESSION_COOKIE, token, {
      path: '/', httpOnly: true, sameSite: 'lax', secure: ctx.cfg.isProd,
      maxAge: ctx.cfg.sessionDays * 86_400,
    });
    return {};
  };

  // Emailed code: sign-up, "forgot password", and staff sign-in.
  app.post('/verify', strict, async (req, reply) => {
    const { token, user, created } = await verifyLoginCode(ctx, {
      email: req.body?.email, code: req.body?.code, ref: req.body?.ref,
    });
    const session = startSession(req, reply, token);
    if (STAFF_ROLES.includes(user.role)) await audit(ctx.db, { actorId: user.id, ip: req.ip, action: 'staff.signin' });
    return { ok: true, created, needsUsername: !user.username, needsPassword: !user.password_hash, ...session };
  });

  // Email and password: how members with a password sign in.
  const loginLimit = { config: { rateLimit: { max: ctx.cfg.passwordRateLimit, timeWindow: '10 minutes' } } };
  app.post('/login', loginLimit, async (req, reply) => {
    let result;
    try {
      result = await passwordLogin(ctx, { email: req.body?.email, password: req.body?.password });
    } catch (err) {
      // A locked account says so, and for how long: the sign-in screen offers "email me a code instead" from it, and a
      // plain "Incorrect password" would send the member back to guessing. A wrong password still looks like a wrong
      // password, never like a lock.
      if (err.reason === 'locked') {
        throw Object.assign(new Error(err.message), { statusCode: 401, reason: 'locked', retryAfterMinutes: err.retryAfterMinutes });
      }
      throw err;
    }
    const session = startSession(req, reply, result.token);
    if (STAFF_ROLES.includes(result.user.role)) await audit(ctx.db, { actorId: result.user.id, ip: req.ip, action: 'staff.signin', details: { method: 'password' } });
    return { ok: true, needsUsername: !result.user.username, ...session };
  });

  // Set or change the password. Also here (not only under /api/me) because the back office host serves only /api/auth.
  app.put('/password', { ...strict, preHandler: app.requireUser }, async (req) => {
    await setPassword(ctx, req.user, req.sessionToken, req.body?.password);
    return { ok: true };
  });

  // ---- Continue with Google (authorization code flow with PKCE) ----
  // The native app starts here too, in the phone's browser, with ?app=1&cc=<its own PKCE challenge>. Its way back is
  // alli://auth: ?c=<one-time code> to swap at /app/exchange, or ?e=<key> as on the web.
  const publicHost = new URL(ctx.cfg.publicUrl).hostname.toLowerCase();
  const back = (reply, key, forApp = false) => reply.redirect(forApp ? `${APP_RETURN_URL}?e=${key}` : `/?e=${key}#login`);

  app.get('/google', strict, async (req, reply) => {
    const forApp = req.query?.app === '1';
    const challenge = forApp ? String(req.query?.cc ?? '') : '';
    if (forApp && !CHALLENGE_RE.test(challenge)) return back(reply, 'google_failed', true);
    if (!googleEnabled(ctx.cfg)) return back(reply, 'google_off', forApp);
    const ref = REF_RE.test(String(req.query?.ref ?? '')) ? req.query.ref : '';
    // The state cookie must be set on the host Google will return to, so start there.
    if (req.hostname.toLowerCase() !== publicHost) {
      const q = new URLSearchParams({ ...(ref ? { ref } : {}), ...(forApp ? { app: '1', cc: challenge } : {}) }).toString();
      return reply.redirect(`${ctx.cfg.publicUrl.replace(/\/$/, '')}/api/auth/google${q ? `?${q}` : ''}`);
    }
    const { url, state, verifier } = startGoogle(ctx.cfg);
    // state.verifier.ref.appChallenge: none of them can contain a dot.
    reply.setCookie(GOOGLE_COOKIE, `${state}.${verifier}.${ref}.${challenge}`, {
      path: '/api/auth/google', httpOnly: true, sameSite: 'lax', secure: ctx.cfg.isProd, maxAge: 600,
    });
    return reply.redirect(url);
  });

  app.get('/google/callback', strict, async (req, reply) => {
    const [state = '', verifier = '', ref = '', appChallenge = ''] = String(req.cookies[GOOGLE_COOKIE] ?? '').split('.');
    reply.clearCookie(GOOGLE_COOKIE, { path: '/api/auth/google' });
    const forApp = CHALLENGE_RE.test(appChallenge);
    const { code, state: returned, error } = req.query ?? {};
    const sameState = state && typeof returned === 'string' && returned.length === state.length
      && timingSafeEqual(Buffer.from(returned), Buffer.from(state));
    if (error) return back(reply, 'google_cancelled', forApp);
    if (!googleEnabled(ctx.cfg) || !sameState || !verifier || typeof code !== 'string') return back(reply, 'google_failed', forApp);
    try {
      const identity = await finishGoogle(ctx, { code, verifier });
      const { token, user } = await googleSignIn(ctx, identity, REF_RE.test(ref) ? ref : null, { session: !forApp });
      if (forApp) {
        // No cookie: this browser is not the app. The app swaps the code for its own session token.
        return reply.redirect(`${APP_RETURN_URL}?c=${await issueAppCode(ctx.db, user.id, appChallenge)}`);
      }
      startSession(req, reply, token);
      return reply.redirect('/');
    } catch (err) {
      if (GOOGLE_FAIL[err.reason]) return back(reply, GOOGLE_FAIL[err.reason], forApp);
      req.log.warn({ err: err.message }, 'google sign-in failed');
      await recordError(ctx.db, { level: 'warn', context: 'google sign-in', err });
      return back(reply, 'google_failed', forApp);
    }
  });

  // The native app's half of Google sign-in: the one-time code from alli://auth?c=…, plus the PKCE verifier it kept.
  app.post('/app/exchange', strict, async (req) => {
    const { token, user } = await exchangeAppCode(ctx, { code: req.body?.code, verifier: req.body?.verifier });
    return { ok: true, token, needsUsername: !user.username };
  });

  app.post('/logout', async (req, reply) => {
    await endSession(ctx.db, req.sessionToken);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

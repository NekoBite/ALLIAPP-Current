import { SESSION_COOKIE, APP_CLIENT_HEADER } from '../constants.js';

/**
 * The session token a request carries. The web build signs in with the httpOnly `sid` cookie; the native app has no
 * cookie jar it can rely on across restarts, so it sends `Authorization: Bearer <token>` instead (same `sessions`
 * table, same token). A bearer header wins when both are present.
 */
export function sessionToken(req) {
  const auth = req.headers?.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m) return m[1];
  }
  return req.cookies?.[SESSION_COOKIE] || null;
}

/**
 * True for the native app, which asks for its session token in the response body. Everyone else (the web build) gets
 * the cookie only: a token in web JavaScript could be read by any injected script.
 */
export const isAppClient = (req) => String(req.headers?.[APP_CLIENT_HEADER] ?? '').toLowerCase() === 'app';

export const SESSION_COOKIE = 'sid';
/** `X-Alli-Client: app` marks a request from the native app: sign-in answers carry the session token in the body. */
export const APP_CLIENT_HEADER = 'x-alli-client';
/** Where Google sign-in sends the native app back to (the app's URL scheme, app.json `scheme`). */
export const APP_RETURN_URL = 'alli://auth';

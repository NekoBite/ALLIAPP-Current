# web/ — build output, do not edit by hand

The ALLI app (NekoBite/alli-app) built for the web, served by `src/app.js`:

- `app/`  — served at `/` and every app screen. Talks to this server's `/api` on the same origin.
- `demo/` — served at `/demo/`. Sample data only, tagged "DEMO · sample data".
- `BUILD` — the alli-app commit these were built from.

Rebuild with `scripts/build-web.sh ../alli-app`, then commit this folder. See "The member site is the
ALLI app" in the top-level README.

# Handoff — the live ALLI Run site (server side), for whoever builds the next feature

_Verified 2026-11-19 on `main` @ `80cc310` (deployed by the owner the same day): 143 tests pass
(`DB_PASSWORD=test npm test`, MariaDB). The next assignment is the **Garden**: read
`alli-app/docs/handoff/garden.md` first. This file is the server half: how this repo works, and where
a new feature like the Garden plugs in._

## Orientation

**What runs where:**
- This repo is production: Fastify 5 + mysql2/MariaDB, Node ESM, plain JS.
- **allirun.allicoin.io** is the member site: the Expo app's web build, committed under `web/app`.
- `/demo/` is the same app on sample data.
- `/classic` is the old member page.
- **admin.allicoin.io/admin/** is the back office, a single file: `public/admin/index.html`.
- The owner deploys with `scripts/deploy.sh` (README, "Updating the app"). Migrations run during
  the deploy.

**What members can do today:**
- Sign in.
- Hold a custodial USDT balance: deposits, withdrawals.
- Buy memberships, with multi-generation commission paid instantly.
- Buy extra run cycles.
- Use the genealogy team tree and invite links.
- Earn stars from runs: 1 star per 200 steps, live star counter, auto-stop.
- Swap stars for ALLI held in-app.

The README's "What works today" table and its sections are current. They were rewritten for the
step rewards.

**Run it locally:**
```bash
(mysqld_safe --user=mysql >/dev/null 2>&1 &)     # MariaDB stops whenever the sandbox restarts
cp .env.example .env    # DB_* , NODE_ENV=development; leave SMTP_URL empty: sign-in codes print to the log
npm run migrate && ADMIN_HOST=admin.allicoin.io npm start      # http://localhost:3000
DB_PASSWORD=test npm test                                      # drops and recreates allirun_test
npm run make-superadmin -- you@example.com
```

## The map

- **`src/app.js`:**
  - Plugins, the admin-host gate (`adminAsset` allowlist), and the static `web/` serving.
  - `GET /api/public/info`.
- **`src/routes/me.js`:**
  - The member API. `GET /api/me` is what the app's `allirun.ts` adapter reads.
  - `perMember(n)` keys rate limits on the session cookie.
- **`src/routes/admin.js`:**
  - The staff API. `need('perm')` guards each route.
  - `COMMISSION_KEYS` decides which settings need `commission.edit` and which need `settings.edit`.
- **`src/services/settings.js`:** `SETTING_DEFAULTS`, `validateSettings`, `currentSettings`,
  `saveSettings`. One versioned JSON row per change in `config_versions`.
- **`src/services/runs.js`:**
  - Start, checkpoint and finish, with `settle` paying a run under the member's row lock.
  - `rewardFor` is the pure rule. The app mirrors it in `src/features/run/stepRewards.ts`.
- **`src/services/swap.js`:** the star → ALLI swap. `src/services/stars.js` has the staff star
  changes and the histories.
- **`src/services/purchase.js`:**
  - Memberships and extra runs, each one transaction with the purchase and commission.
  - **The template for a paid seed.**
- **`src/services/ledger.js`:** `post()`, the only way USDT moves. Use bigint units from
  `src/lib/money.js`.
- **`migrations/`:** numbered SQL files, applied once in order. The next one is **014**.
- **`public/admin/index.html`:**
  - Plain JS helpers: `api`, `modal`, `toast`, `fail`, `can`, `isSuper`.
  - `PAGES` is the page registry with an `allow` rule per page.
  - `pageQuests` (Quests & Rewards) is the newest example of a settings page with per-card Save.
- **`scripts/build-web.sh ../alli-app`:** rebuilds `web/app` and `web/demo` from a sibling alli-app
  checkout.

## Invariants

- **Money is bigint base units (18 decimals) and moves only through `ledger.post`.** Inside the
  transaction that also writes the purchase row:
  - DECIMAL strings meeting JS numbers lose cents.
  - A balance written outside the ledger breaks the "ledger matches balances" tests and the books.
- **Every balance that is not money still has its own signed history.**
  - `run_cycle_entries`, `star_entries` and `alli_entries` each hold one row per change, with the
    total after it.
  - The history row goes in the same transaction as the `users` column update.
  - The member's history screens and the back office read those tables. A bare column update makes
    a balance nobody can explain.
- **Lock the member's row (`SELECT … FOR UPDATE`) before reading a balance you are about to change.**
  The race tests fire 5–10 simultaneous requests. Without the lock, balances go negative or a run
  pays twice.
- **Requests that change balances take an `Idempotency-Key`, and a repeat returns the first answer.**
  Phones retry. Without it a double tap buys twice.
- **The phone reports, the server decides.** The server's own numbers win, even with the step
  limit off (the owner relaxed anti-cheat for steps only).
- **Settings: a new key needs a default in `SETTING_DEFAULTS` *and* a line in `validateSettings`.**
  `validateSettings` builds its output from the keys it knows. A key missing there is **silently
  dropped** on the next save from the back office.
- **Setting changes in migrations are a new `config_versions` row with `JSON_SET`,** so they show
  in the settings history. Never use UPDATE on an old row.
- **Staff actions are audited** with `audit()`, with a reason where a balance changes. Staff never
  see a member's password hash, and members never see a staff reason.
- **The admin host serves only `/admin`, `/api/admin`, auth, health and the `adminAsset` allowlist.**
  A new image or script the back office loads must be added to that list, or it 404s there. That
  happened once already: the member panel would not open.

## Decisions already made

- **Stars are integers.** They are earned whole, from runs, and swapped whole. The Garden pays
  fractions; how to reconcile that is an open question for the owner (see the Garden handoff).
- **Membership run cycles come from the member's shoe tier:**
  - `shoeTiers.*.runsPerRenewal`: Leather 1, Silver 30, Gold 30.
  - `runCyclesPerMembership` is kept in settings, but **nothing reads it any more**.
- **Extra run cycles:** 0.8333333 USDT each, at most 30 a month, and only with an active membership.
- **Members without a membership** can run and swap, but earn no downline commission.
- **The ALLI from swaps stays in-app** (`users.alli_balance`). Sending it on-chain needs the ALLI
  token contract and a funded payout wallet. It should reuse the withdrawal design, which signs,
  saves, then broadcasts.
- **The step limit is off.** `maxStepsPerMinute: 0`, set by migration 013 at the owner's request.
- **Every date bucket is UTC:** the daily star limit, the extra-run month, and the run-cycle month.
- **The web app is build output committed here** (`web/`, with `web/BUILD` naming the alli-app
  commit), so the server never needs the Expo toolchain.

## Deliberately not built

- **The Garden, the Market, NFT shoe purchases, quests and the card.** Their app screens are behind
  "Coming soon".
- **Sending ALLI on-chain.**
- **A per-member timezone.**

## Traps

- **MariaDB stops when the sandbox restarts.** Every test then fails at once, which looks
  alarming. Restart it with `mysqld_safe` and rerun.
- **Run tests through `npm test` only.**
  - It sets `--test-concurrency=1`.
  - Two test files in parallel drop each other's database.
- **`staffLogin(t, email, …)` needs the user to exist first.** Call `makeUser`.
- **Some tests change shared settings** (commission levels, tiers). A test that needs specific
  settings must set them itself and restore them.
- **Route rate limits are per IP by default**, and the test config does not raise per-route limits.
  - A test making more than ~20 calls a minute to one route gets 429.
  - Use `perMember(n)` for routes a member calls often.
- **JSON in migrations.**
  - `JSON_EXTRACT` returns JSON. Mixed with a literal inside `IF()`, it can come back as a
    string. `CAST(… AS SIGNED)` where a number is meant.
  - Migration 012 shipped that bug in testing first; settings validation caught it.
- **A single-quoted test title containing an apostrophe** kills the whole file with a SyntaxError
  that reports as one failed "test".
- **`scripts/build-web.sh` needs a clean alli-app tree** (or `ALLOW_DIRTY=1` for a local look).
  - Commit the app, push it, rebuild, then commit `web/` here. The hashed bundle names change on
    every build.
  - A test checks that every asset the app references is committed.
- **Checking the back office in a browser:** run Playwright Chromium with
  `--host-resolver-rules=MAP admin.allicoin.io 127.0.0.1`, and open `http://admin.allicoin.io:3000/admin/`.
  - Sign-in codes are in the server log.
- **The sandbox cannot reach allirun.allicoin.io** (the proxy answers 403). Everything is verified
  locally, and the owner deploys and reports back.
- **The owner deploys PRs as merged to `main`.**
  - A draft PR is not deployed. The owner once deployed before merging and saw no change.
  - Say clearly which PR must be merged.

## Where a Garden would plug in

A sketch, not a decision. Confirm the owner's answers first.

- **A migration (014):**
  - A `garden_plots` table. Store the engine's plot state as JSON plus query columns (user, seed,
    planted_at, died_at, retired), as `server/migrations/005_garden.sql` does in alli-app.
  - `garden` added to the `star_entries.kind` ENUM.
  - Garden settings as a `config_versions` row.
- **A `src/services/garden.js`:**
  - Every action locks the member's row, loads their plots, runs `settle`, applies the action, and
    saves.
  - Plant charges through `ledger.post` (USDT) or `alli_balance` with an `alli_entries` row (ALLI),
    modelled on `purchase.js`.
  - Claim writes `star_entries`.
- **The engine is TypeScript in alli-app.** Bundle the shared modules (`care.ts`, `rules.ts`,
  `catalog.ts`, `quests.ts`) with esbuild (it is in alli-app's `node_modules`) into a committed
  `src/shared/garden.js` here, with the commit it came from. That follows the same pattern as
  `web/BUILD`. Re-implementing the engine in JS gives two copies that drift.
- **Routes in `me.js`** with `perMember` limits and idempotency keys.
- **A back-office page:** seeds, prices and rewards, modelled on `pageQuests`.
- **Tests:**
  - Port alli-app's `server/test/garden.test.ts` cases.
  - Add race and idempotency tests, as `test/runs.test.js` and `test/rewards.test.js` have.

# Handoff — the live ALLI Run site (server side), for whoever builds the next feature

_Verified 2026-11-22 on `main` @ `9c300f7`: `npm test` 188 passed (MariaDB), and CI is green. The owner merged
and deployed everything through #45 (ALLI withdrawals plus a fresh `web/` built from alli-app `d745bfc`).
Member accounts were cleared for launch with `npm run reset-for-launch`. Google sign-in is configured on the
server._

_The next assignment is **native app downloads** (Android APK from alliapp.io; iPhone via TestFlight or the App
Store). Read `alli-app/docs/handoff/native-apps.md` first. The server part, which comes first, is native sessions
(a bearer token next to the cookie) and a one-time-code handoff for Google sign-in._

_**Garden v2** is still designed but not started: `alli-app/docs/handoff/garden.md`, then
`docs/garden-design.md` here. Its migrations must now start at **020** (018 is ALLI withdrawals, 019 the native app's Google sign-in codes)._

_This file is about how this repo works._

## Orientation

**What runs where:**
- This repo is production: Fastify 5 + mysql2/MariaDB, Node ESM, plain JS.
- **alliapp.io** (`PUBLIC_URL`; formerly allirun.allicoin.io) is the member site: the Expo app's web build,
  committed under `web/app`.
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
- Swap stars for ALLI held in-app, and withdraw it as the ALLI token (Settings → Withdrawals, off by default;
  always reviewed).
- Sign in with Google (`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`).
- Old AURA RUN accounts: archive import, moves with sponsor and team (balances never move), a Silver/Gold free
  month on move (`legacyFreeMembershipDays`), and old-team stand-ins in the member's downline (`oldTeam`).

**Switches that limit free accounts:**
- `freeTierWithdrawals`: off means a member who never bought a membership withdraws only USDT they deposited,
  and no ALLI.

The README's "What works today" table and its sections are current. They were rewritten for the
step rewards.

**Run it locally:**
```bash
apt-get install -y mariadb-server                # a fresh cloud sandbox has none; then create the DB user
(mysqld_safe --user=mysql >/dev/null 2>&1 &)     # MariaDB stops whenever the sandbox restarts
cp .env.example .env    # DB_* , NODE_ENV=development; leave SMTP_URL empty: sign-in codes print to the log
npm run migrate && ADMIN_HOST=admin.allicoin.io npm start      # http://localhost:3000
DB_PASSWORD=test npm test     # drops and recreates allirun_test. Move .env aside first (see Traps)
npm run make-superadmin -- you@example.com
```

## The map

- **`src/app.js`:**
  - Plugins, the admin-host gate (`adminAsset` allowlist), and the static `web/` serving.
    - It serves `/_expo/`, `/assets/` and `/demo/` with `preCompressed: true`: the `.br` or `.gz`
      sibling the browser accepts.
    - `/_expo/` and `/assets/` are cached as immutable, because every file name there carries a content
      hash.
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
  - **Garden v2 hooks in here.** The Garden's share of each sale's profit (its "rain") is booked
    inside this transaction, after the commission (`gardenPool.addRain`, in the design).
  - It is also the template for planting Cherries and paying Garden commission.
- **`src/services/ledger.js`:** `post()`, the only way USDT moves. Use bigint units from
  `src/lib/money.js`.
- **`migrations/`:** numbered SQL files, applied once in order. The next one is **020** (019 is `app_sign_in_codes`, the native app's Google handoff) (014 is old AURA RUN
  accounts and the default sponsor, 015 is sweeps, 016 the hot wallet, 017 notifications; Garden v2's plan below said
  014–016, so shift it to 018–020).
- **`src/services/sweeps.js` + `src/workers/payouts.js`:** the treasury is the gas tank. The treasury worker pays
  withdrawals and sweeps deposits; it is the only process with the treasury key and the deposit seed. README,
  "The treasury and sweeping".
- **`src/services/legacy.js` / `src/services/sponsor.js`:** old AURA RUN accounts (archive import, members' requests,
  moving an old account) and the default sponsor. README, "Old AURA RUN accounts" and "Default sponsor".
- **`public/admin/index.html`:**
  - Plain JS helpers: `api`, `modal`, `toast`, `fail`, `can`, `isSuper`.
  - `PAGES` is the page registry with an `allow` rule per page.
  - `pageQuests` (Quests & Rewards) is the newest example of a settings page with per-card Save.
- **`scripts/build-web.sh ../alli-app`:** rebuilds `web/app` and `web/demo` from a sibling alli-app
  checkout, then runs **`scripts/precompress.mjs`**. That writes `.br` and `.gz` copies of every script,
  wasm module and font.
- **`docs/garden-design.md`:** Garden v2 on this server. Nothing in it is built yet.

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
- **A sponsor changes only through `services/sponsor.js` `moveSponsor`**, which refuses loops and writes a
  `sponsor_changes` row. Members who joined with an invite link (`sponsor_source = 'invite'`) are never moved.
- **Staff actions are audited** with `audit()`, with a reason where a balance changes. Staff never
  see a member's password hash, and members never see a staff reason.
- **The admin host serves only `/admin`, `/api/admin`, auth, health and the `adminAsset` allowlist.**
  A new image or script the back office loads must be added to that list, or it 404s there. That
  happened once already: the member panel would not open.

## Decisions already made

- **Stars are integers.** They are earned whole, from runs, and swapped whole. Garden v2 pays its fruit
  in USDT through the ledger, not in stars, so it never touches them.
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
- **The web app is compressed at build time, not per request** (`preCompressed`).
  - Measured at 4 Mbit/s: the main app script goes from 3.4 MB to 0.7 MB.
  - The Garden's CanvasKit wasm goes from 8.1 MB to 2.5 MB, and the demo tree appears after 6.6 s
    instead of 18.3 s.
  - The cost is about 20 MB of committed `.br`/`.gz` files, plus about a minute per build.

## Deliberately not built

- **The Garden, the Market, NFT shoe purchases, quests and the card.** Their app screens are behind
  "Coming soon".
  - The Garden v2 design is complete apart from the open questions in alli-app's handoff.
  - `/demo/garden` shows the old v1 tree scene.
- **Long-term caching for `/demo/` assets.** Repeat visits revalidate (304), which is acceptable for a
  pitch demo.
- ~~Native app sessions.~~ Built: a bearer token next to the cookie, and a one-time-code Google handoff. README,
  "Sessions in the native app".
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
- **`scripts/build-web.sh` needs a clean alli-app tree** (or `ALLOW_DIRTY=1` for a local look; then
  `git restore web && git clean -fd web` before committing anything).
  - Commit the app, push it, rebuild, then commit `web/` here. The hashed bundle names change on
    every build.
  - The build takes about 2.5 minutes, about 1.5 of them Brotli on the 8 MB wasm.
  - Tests check that every asset the app references is committed, **and** that each script, wasm and
    font has its `.br`/`.gz`. A bare `expo export` therefore fails CI on purpose.
- **A local `.env` copied from `.env.example` sets `ADMIN_HOST`.** It turns on the admin-host gate, and
  about 50 tests fail with 404s. CI has no `.env`. Move yours aside while running `npm test`.
- **Checking the back office in a browser:** run Playwright Chromium with
  `--host-resolver-rules=MAP admin.allicoin.io 127.0.0.1`, and open `http://admin.allicoin.io:3000/admin/`.
  - Sign-in codes are in the server log.
- **The sandbox cannot reach the live site** (the proxy answers 403). Everything is verified
  locally, and the owner deploys and reports back.
- **A deploy does not rebuild the member site.** `web/` is committed build output. After any alli-app change, run
  `scripts/build-web.sh ../alli-app` and commit `web/`, or the site keeps the old app. It ran a 20 Nov build until
  #45, and the owner reported "missing" features that were merged but never built. `web/BUILD` names the commit.
- **Migration numbers:** 018 is ALLI withdrawals, 019 is the native app's Google sign-in codes. `docs/garden-design.md`
  was written expecting 018–020; Garden v2 must use 020 and up.
- **`npm run reset-for-launch` already ran in production** (2026-11-22). It is a dry run without `--confirm`.
  Only staff and the two member accounts the owner named were kept.
- **The BSC RPC must allow `eth_getLogs` over a useful range, or deposits stop being seen.**
  - 2026-11-23: the free 1rpc.io plan ran out, then `bsc-dataseed.bnbchain.org` refused `eth_getLogs` outright, then
    QuickNode's free (Discover) plan allowed only 5 blocks per request. The watcher fell ~445,000 blocks (days) behind.
  - The watcher shrinks the range when refused, and stops with one clear line (`RPC_REFUSES_GETLOGS`) when even one
    block is refused.
  - Live deposits (`BSC_WS_URL`, `src/services/liveDeposits.js`): the RPC pushes USDT transfers into deposit addresses
    over a WebSocket and each is credited once it has its confirmations. Polling stays as a backstop (every 60 s while
    the feed is up). Not yet seen running against the live provider at the time of writing.
  - The back office dashboard shows a red "Deposits need attention" card when the watcher fails, stops, or falls more
    than 1,000 blocks behind (`depositStatus`).
  - A member who is waiting can be credited at once from the transaction hash:
    `npm run credit-deposit -- 0xHASH` (dry run), then add `--confirm`. It reads the receipt, which no plan caps, and
    the watcher skips the deposit when it gets there.
- **The owner deploys PRs as merged to `main`.**
  - A draft PR is not deployed. The owner once deployed before merging and saw no change.
  - Say clearly which PR must be merged.

## Where Garden v2 plugs in

`docs/garden-design.md` is the plan. It replaces the earlier sketch in this file, which was for the v1
star-paying game. In short:
- **Migrations:**
  - **018:** pools, groves, inflows, picks, sales, commissions.
  - **019:** the settings row.
  - **020:** Morning dew plays.
- **`gardenPool.addRain`** is called inside `purchase.js`'s transaction.
- **`garden.js`:** plant, pick, sell back, and grow seeds.
- **Routes** in `me.js` and `admin.js`, plus a back-office Garden page.
- **No worker:** rain is shared at the moment of each sale, using an accumulator, so nothing runs at
  night.
- **No v1 engine port:** the v1 TypeScript engine (`care.ts`) is not ported. Garden v2's rules are
  simple enough to live in this repo's JS services.

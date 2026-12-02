# Handoff — the live ALLI APP site (server side), for whoever builds the next feature

_Verified 2026-11-29 on `main` @ `4e29acf` (the merge of #88): `npm test` 268 passed against MariaDB, CI green, and
`npm run docs:check` clean. The owner merges and deploys every pull request through #88 with `scripts/deploy.sh`._

_**What to read first:** this file, then [`docs/project-spec.md`](../project-spec.md) (what the platform must do, with
numbered requirements and the register of client change requests) and [`docs/HANDOVER.md`](../HANDOVER.md) (running it
day to day). The README has the SSH cheat sheet._

_**The next assignments** are both waiting on the owner: **native app downloads** (Android APK from alliapp.io, iPhone
via TestFlight or the store; read `alli-app/docs/handoff/native-apps.md`; native sessions are already built) and
**Garden v2** (designed, not started: `alli-app/docs/handoff/garden.md`, then `docs/garden-design.md`). The next free
migration is **027**._

### What changed since the last full verification (22 Nov)

- **24 Nov:** ALLI deposits (021), ALLI sweeping (022), the back-office ALLI report, **Credit a missed deposit**
  (`deposits.credit`), the member's own-wallet ALLI read on chain; commission roll-up (024); `npm run set-sponsor`
  (023, the `manual` sponsor source).
- **25 Nov:** transfers between members (025; `transfersEnabled` ships off); the platform is called **ALLI APP**
  (technical names unchanged); a membership gives Silver's 30 run cycles.
- **27 Nov:** password rules and a five-guess lock, staff unlock or reset a password, staff change a member's sponsor
  from the back office.
- **29 Nov:** **the deposit check**, sweeps that move only credited funds, and deploys that restart stale workers
  (026). See "Deposits are never left uncredited" under Decisions and the 2026-11-29 incident in the spec.

_Earlier notes (RPC and live deposits, 23 Nov) are under "Decisions already made"._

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
- Deposit the ALLI token to their deposit address (the same one as USDT); it joins the same ALLI balance.
- Send USDT or in-app ALLI to another member instantly (`transfersEnabled`, off until the owner turns it on).
- Sign in with a password that has rules and a lock (8+ characters, a letter and a number; five wrong guesses lock
  password sign-in for 15 minutes, the emailed code still works).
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
- **`migrations/`:** numbered SQL files, applied once in order. The next one is **029**. 027 and 028 are the Garden. Recent ones: 019 the native
  app's Google sign-in codes, 020 the unverified same-email setting, 021 ALLI deposits, 022 ALLI sweeps, 023 the `manual`
  sponsor source, 024 commission roll-up, 025 transfers, 026 `worker_state.value` as TEXT. (014 is old AURA RUN accounts
  and the default sponsor, 015 sweeps, 016 the hot wallet, 017 notifications.) Garden v2's plan below said 014–016, so
  shift it to 027 and up.
- **`src/services/sweeps.js` + `src/workers/payouts.js`:** the treasury is the gas tank. The treasury worker pays
  withdrawals and sweeps deposits; it is the only process with the treasury key and the deposit seed. README,
  "The treasury and sweeping".
- **`src/services/legacy.js` / `src/services/sponsor.js`:** old AURA RUN accounts (archive import, members' requests,
  moving an old account), the default sponsor, and `changeSponsor()` (one member, by hand: the back office and
  `npm run set-sponsor`). README, "Old AURA RUN accounts" and "Default sponsor".
- **`src/services/transfers.js`:** member-to-member transfers, one `READ COMMITTED` transaction with both member rows
  locked. Design: `docs/design/2026-11-25-internal-transfers.md`.
- **`src/services/reconcile.js` + `src/workers/deposits.js`:** the deposit check (below). `src/services/deposits.js`
  and `liveDeposits.js` are the watcher and the live feed it backs up.
- **`src/lib/password.js` + `src/services/auth.js`:** `passwordProblem()` (the rules), scrypt hashing, and the lock
  (`MAX_PASSWORD_ATTEMPTS`, `PASSWORD_LOCK_MINUTES`).
- **`scripts/check-docs.js`:** `npm run docs:check`, run by `npm test`. It fails when a setting, permission, migration,
  npm script or environment variable is in the code but not in the documents.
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
- **A sweep moves only what was credited** (`creditedUnswept` in `sweeps.js`), never the address's whole balance. An
  uncredited deposit has to stay at its address until the deposit check finds it.
- **Transactions that read a balance and then change it under another member's concurrent change run at `READ
  COMMITTED`** (`withTx(..., { isolation })`), as transfers, stars and run cycles do. Under REPEATABLE READ MariaDB
  answers the conditional update with `ER_CHECKREAD` and the request fails.
- **A hot-wallet transaction waits for any other one** (withdrawal, gas transfer, treasury move): they share a nonce.
- **Staff actions are audited** with `audit()`, with a reason where a balance changes. Staff never
  see a member's password hash, and members never see a staff reason.
- **The admin host serves only `/admin`, `/api/admin`, auth, health and the `adminAsset` allowlist.**
  A new image or script the back office loads must be added to that list, or it 404s there. That
  happened once already: the member panel would not open.

## Decisions already made

- **The blockchain connection (RPC) is NodeReal's free MegaNode plan** (since 2026-11-23).
  - `.env` on the server: `BSC_RPC_URL=https://bsc-mainnet.nodereal.io/v1/<key>` and
    `BSC_WS_URL=wss://bsc-mainnet.nodereal.io/ws/v1/<key>`, the same key in both. The key is only in the server's
    `.env`, never in git. It was once pasted into a chat, so the owner may replace it: create a new key in NodeReal and
    put it in both lines, then restart both workers.
  - The plan, as the owner's NodeReal dashboard shows it: **10M CU a month, 150 CU a second**. `eth_getLogs` costs 50
    CU, so at most 3 a second.
  - Both workers use `BSC_RPC_URL`: the deposit watcher and the payout worker (balances, withdrawals, sweeps). Only the
    deposit watcher uses `BSC_WS_URL`.
  - `DEPOSIT_BLOCK_CHUNK` is **not set** (default 1,000 blocks per `eth_getLogs`). Leave it unset on NodeReal: a small
    value made catching up take hours and cost far more CU.
  - Budget: the deposit backstop check (once a minute while the live feed is up) is about 2.2M CU a month. The payout
    worker's use was not measured yet. To stay within 10M a month, daily **CU Usage** on the NodeReal dashboard should
    stay under about 300,000. If it is higher: `PAYOUT_POLL_MS=30000` and `WALLETS_POLL_MS=120000` in `.env`, then
    `pm2 restart allirun-payouts --update-env`. Upgrade only if that is not enough (NodeReal Growth was $39 a month
    for 500M CU in Nov 2026).
  - Rejected: 1rpc.io free (ran out), BNB Chain's public `bsc-dataseed` (refuses `eth_getLogs`), QuickNode's free plan
    (5 blocks per `eth_getLogs`; its webhooks need the $49 Build plan), and paid webhook services (Moralis, GetBlock):
    the WebSocket subscription is as fast and costs nothing extra.
- **Deposits are credited live** (`src/services/liveDeposits.js`, on when `BSC_WS_URL` is set).
  - The RPC pushes each USDT transfer into a member's deposit address. It is credited once it has
    `DEPOSIT_CONFIRMATIONS` (15, about 10 seconds), through `creditDepositTx`, which re-reads the receipt over HTTPS.
  - Polling (`scanDeposits`) keeps running as the backstop: every 60 s (`DEPOSIT_BACKSTOP_POLL_MS`) while the feed is
    connected, every 15 s (`DEPOSIT_POLL_MS`) when it is not.
  - Both paths credit once per (transaction, log index), so nothing is credited twice.
  - Seen working on the server on 2026-11-23: `live deposits: watching {"addresses":19,"subscriptions":1}` and
    `live deposits: connected`. A small test deposit through the live path had not been confirmed yet at the time of
    writing.

- **Deposits are never left uncredited** (29 Nov, #88). The watcher reads only blocks newer than its last scan, so a
  deposit it skips stays skipped. Three layers now stand behind it:
  - **The deposit check** (`reconcileDeposits`), run by the watcher every `RECONCILE_POLL_MS` (10 minutes) and by `npm run
    reconcile-deposits`: every deposit address's USDT and ALLI on the chain against what was credited and not swept
    (Multicall3, 300 addresses per call, one by one if the chain has none). Where the chain holds more, it reads that
    address's Transfer history from the member's sign-up and credits what is missing, once per transaction and log.
    Cost: one batched `eth_call` per token per run while everything adds up; `eth_getLogs` only for an address that
    does not. What it cannot explain goes on the Dashboard and is e-mailed to superadmins once.
  - **Sweeps move only credited funds**, so a missed deposit is not carried into the hot wallet unseen.
  - **`scripts/deploy.sh` restarts a worker whenever it runs code older than the files on disk**, checks it stays up and
    that the deposit watcher reports watching USDT and ALLI, and warns about a worker missing from PM2. Use
    `--workers` once to bring the deploy that introduced this up to date: the first run still uses the old script.
- **Passwords have rules and a lock** (27 Nov, #83). The emailed code always works, so a locked account is never lost.
  Staff can unlock or reset (`members.manage`, audited) but never see or set a password.
- **Transfers between members ship off** (25 Nov). They need legal sign-off before the owner switches them on
  (spec, OPEN-8). The free-tier rule of withdrawals applies to them.
- **A sponsor set by hand is final** (24 Nov): `manual` is never replaced by the default sponsor or an old-account move.
- **Stars are integers.** They are earned whole, from runs, and swapped whole. Garden v2 pays its fruit
  in USDT through the ledger, not in stars, so it never touches them.
- **Membership run cycles come from the member's shoe tier:**
  - `shoeTiers.*.runsPerRenewal`: Leather 1, Silver 30, Gold 30.
  - `runCyclesPerMembership` is kept in settings, but **nothing reads it any more**.
- **Extra run cycles:** 0.8333333 USDT each, at most 30 a month, and only with an active membership.
- **Members without a membership** can run and swap, but earn no downline commission.
- **ALLI held in-app is one balance** (`users.alli_balance`): swaps, old-account credit and ALLI deposits
  (`alli_deposits`, kind `deposit` in `alli_entries`). Withdrawals pay it out from the hot wallet's ALLI.
  Deposited ALLI is swept into the hot wallet after the USDT at the same address (`sweeps.currency`).
- **The web server reads the chain** (read-only, `ctx.chainReader`, null without `BSC_RPC_URL`): members' own-wallet ALLI
  and the back office's Credit a missed deposit. Cached a minute per address to spare NodeReal CU. Tests set
  `t.ctx.chainReader` to a fake.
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
- **Migration numbers:** the next free one is **027** (the list is under "The map"). `docs/garden-design.md` was
  written expecting 018–020; Garden v2 must use 027 and up. `npm run docs:check` fails when this note is behind.
- **`npm test` on MariaDB 13** fails the `run-cycles` concurrency test even on unmodified `main`; CI runs MariaDB 10.11
  and is green. When it fails locally, check which version you have before debugging it.
- **The first deploy of a change to `scripts/deploy.sh` still runs the OLD script** (the shell had already read it).
  Run it once more, or pass `--workers` that first time.
- **Documents are part of the change.** A pull request that changes behaviour edits `docs/project-spec.md` (the
  requirement, the change log row, the register) in the same pull request; `npm run docs:check` runs in CI and says
  what it can see is missing. Spec, section 15.
- **`npm run reset-for-launch` already ran in production** (2026-11-22). It is a dry run without `--confirm`.
  Only staff and the two member accounts the owner named were kept.
- **The BSC RPC must allow `eth_getLogs` over a useful range, or deposits stop being seen.** What happened on
  2026-11-20 to 23:
  - The free 1rpc.io plan ran out of requests. Deposits, balances and payouts all stopped, with no warning anywhere.
  - `bsc-dataseed.bnbchain.org` then refused `eth_getLogs` outright, with `-32005 limit exceeded` even for one block.
    That error looks like a range cap but is not one.
  - QuickNode's free plan allowed only 5 blocks per request (`-32615 eth_getLogs is limited to a 5 range`).
  - The watcher fell about 445,000 blocks (2–3 days) behind, and members' deposits waited. A member complained first.
  - What exists now, so it cannot happen silently again:
    - the watcher halves the range when refused, and stops with one clear line (`RPC_REFUSES_GETLOGS`) when even one
      block is refused (#49, #50);
    - the back office dashboard shows a red **Deposits need attention** card when the watcher keeps failing, has not
      finished a check for 5 minutes, or is more than 1,000 blocks behind (`depositStatus`, #52);
    - a waiting member can be credited at once from the transaction hash: `npm run credit-deposit -- 0xHASH` (dry
      run), then add `--confirm`. It reads the receipt, which no plan caps, and the watcher skips that deposit when it
      gets there (#51).
  - **Test a new RPC before switching.** It asks for USDT transfers into the hot wallet over 1 block, then 1,000 blocks,
    filtered by recipient as the watcher does. Both must answer with `"result"`; an `"error"` means it cannot run
    deposits:
    ```bash
    RPC='https://new-provider/…'
    for N in 1 1000; do TO=$(printf '0x%x' $((0x807f572+N-1))); curl -s -X POST -H 'content-type: application/json' \
      --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getLogs\",\"params\":[{\"fromBlock\":\"0x807f572\",\"toBlock\":\"$TO\",\"address\":\"0x55d398326f99059ff775485246999027b3197955\",\"topics\":[\"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef\",null,\"0x00000000000000000000000031887643d8f8fd464ba9e3f54c551663d05299e2\"]}]}" \
      "$RPC" | head -c 120; echo; done
    ```
  - The worker logs only `scanned A-B, credited N` when a whole catch-up finishes. Progress during a long one is the
    `deposits.last_block` row in `worker_state`.
  - Since #88 `scripts/deploy.sh` restarts a worker that runs older code by itself (`--workers` forces it); `.env`
    changes still need `pm2 restart <name> --update-env`.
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

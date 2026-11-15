# ALLI Run app (allirun.allicoin.io)

Backend and web UI for ALLI Run memberships. It covers:

- onboarding and sign-in: one email field, then a password or an emailed 6-digit code; Google sign-in; a wallet the member holds the keys to
- usernames
- the referral tree
- custodial USDT balances on BNB Chain
- membership purchases with instant multi-generation commission

Admin settings are versioned and audited. The treasury address is protected.

## What works today

| Area | Status |
|---|---|
| Onboarding and sign-in (design: Figma "01 Onboarding & Sign In"). One email field decides the road: a member with a password goes to the password screen, everyone else is emailed a 6-digit code (six boxes, paste fills all six, "Resend in 0:42" countdown). After a code: choose a password (**Skip** allowed; it is offered again at the next code sign-in, and can be set in Profile), then a username, then the **"Your wallet is ready"** screen, shown once. "Forget Password?" emails a code and then asks for a new password. No password rules and no limit on wrong passwords in this phase. **Continue with Google** (see below). Member profile page (account details, wallet, change password) | Done |
| Referral links `/r/<username>`; sponsor fixed at sign-up | Done |
| Team tree for members: `GET /api/me/downline` gives each member an opaque `key` and the `parent` key of the member they joined under (`null` = under you), for the app's genealogy chart. No internal ids or emails | Done |
| Usernames: self-chosen, unique ignoring case, set once | Done |
| Per-user deposit address (HD-derived from an xpub; no keys on the server) | Done |
| Deposit watcher: credits USDT transfers once, after confirmations | Done |
| Buy membership from balance; time and run cycles stack (30 run cycles per membership) | Done |
| Extra run cycles add-on: per-run price, monthly cap, commission on percent levels | Done |
| Free run cycles: 1 for every new sign-up (setting, 0 = off), and manual add/remove by staff with the `members.run_cycles` permission (reason required, audited, member sees a note) | Done |
| Dashboard revenue = memberships + extra runs + withdrawal fees, shown per source | Done |
| Commission paid instantly to N generations, configurable; lapsed members skipped | Done |
| Admin API: prices, commission rates, durations; every change versioned and audited | Done |
| Treasury change: superadmin, wallet signature, 24 h delay, email alerts, cancel | Done |
| Member web UI: sign-in, username, balance, deposit, buy, invite link, team, history | Done |
| **Member site is the ALLI app** (web build of NekoBite/alli-app at `/`, demo at `/demo/`, previous page at `/classic`), see "The member site is the ALLI app" | Done |
| Withdrawals: request → admin approval → payout worker sends, with refunds on reject/cancel/failure | Done |
| **Sweeper** (moves deposits from user addresses to the treasury) | **Not built yet** |
| Back office (dashboard, members, withdrawals, commissions, logs, commission config, settings, wallet & treasury, staff & roles) | Done |
| Maintenance mode, invite-only sign-up, member suspension, superadmin balance adjustment | Done |
| Start a run: uses one run cycle, with or without a membership (API for the app, plus a "Start free test run" button on the member site for accounts without a membership). One free cycle for existing accounts that had none | Done |
| Alli stars balance: per member, changed by staff with the `members.stars` permission (reason required, audited, limited per change, member sees a note). Reference value shown on the site (setting, 0 hides it) | Done |
| **Earning stars, redeeming stars → ALLI, Gold position (60 stars per package), quests, tournaments** (vendor features) | **Waiting for the earning and Gold rules** |
| **Legacy user import** (emails, sponsor tree) | **Waiting for an export sample** |
| **Step counting / run cycles** | **Waiting for the run-cycle rules** |

## How the money works

- Each user has a deposit address `m/44'/60'/0'/0/<user id>`. The server knows only the
  **xpub**, so it can derive addresses but cannot move funds. The seed stays offline with the
  client. The sweeper will run separately with access to it.
- Balances are kept in the database. `balances.available` always equals the sum of that user's
  `ledger_entries` (append-only), and the tests check this.
- **Buying a membership** happens in a single database transaction:
  1. Debit the price from the buyer.
  2. Extend their membership and add run cycles.
  3. Credit each eligible sponsor up the tree with their commission.

  Either all of it happens or none of it does. A balance can never go negative, even under
  double-clicks or concurrent requests.
- **Extra run cycles** can be bought on top of an active membership. They cost `extraRunPrice`
  per run (0.8333333 USDT, i.e. 25 USDT / 30), with at most `extraRunMaxPerMonth` per member per
  calendar month. They pay commission on the **percent** levels only: a fixed 5 USDT level on a
  0.83 USDT purchase would pay out more than the platform earned. Run cycles never expire.
- **Commissions are credited instantly** to the sponsor's balance. No on-chain transfer happens
  per commission. Users move money out with withdrawals.
- **Settings validation refuses** any configuration that would pay out more commission than the
  price.
- **Every balance update casts amounts to an exact decimal in SQL.** MariaDB would otherwise do
  the arithmetic in floating point. A test checks this with amounts like 0.1, 0.2 and 50.01.

## Member pages never fail silently

After signing in or saving a password, the member page loads the account and its lists. Each list (team, history,
withdrawals, run cycles, stars) loads on its own: one that fails shows "Couldn't load this list. Try again" in its place, or
stays hidden if it is optional (run cycles, stars), and the rest of the dashboard still appears. If the account itself cannot
be loaded, the page shows "We couldn't load your account" with **Try again** and **Sign out**, instead of staying frozen on
the previous screen. A signed-out visitor (HTTP 401) still just sees the landing page, and maintenance mode still shows its own screen.

## Free and manual run cycles

Run cycles that are **not bought** live in `run_cycle_entries` (one signed row per change, with the member's total
after it). Bought ones stay in `purchases`. Nothing in this table is revenue, pays commission, or counts toward the
extra-runs monthly cap.

- **Free sign-up run cycle.** `signupRunCycles` (Commission Config, default `1`, `0` = off) is given once, in the same
  transaction that creates the account, for both email-code and Google sign-up. `UNIQUE (user_id, grant_key)` makes a
  second grant impossible. Existing members, staff added in the back office and imported legacy users do not get it.
  The landing page reads the number live from `GET /api/public/info`.
- **Manual changes by staff.** Member detail, **Adjust run cycles** (permission `members.run_cycles`; superadmins have
  it). `POST /api/admin/members/:id/run-cycles` takes `{ change, reason, note?, expected? }`:
  - It adds or removes a **number**, not a "set to" value, so cycles the member bought a moment ago are never wiped
    out. The form's "Set the total to…" is turned into a change plus `expected` (the count the admin saw); if the
    member's count has moved since, the server answers 409 and nothing changes.
  - `reason` is required and staff-only. `note` is optional and shown to the member in their history.
  - One change is limited to `maxRunCycleAdjustment` (Settings, default `300`), and a member can't go below 0.
  - Every change is audited as `member.adjust_run_cycles`, and shows in the member's run-cycle history in the back office.
- **Bulk: many members at once.** Members page (permission `members.run_cycles`): tick members, or use "Give run
  cycles to all N in this search" (the current search, status and registration dates), then enter the number for each
  member, a reason (staff only) and an optional note. The dialog first counts who will get them.
  `POST /api/admin/run-cycles/bulk` takes `{ userIds | filter, change, reason, note?, dryRun? }` with an
  `Idempotency-Key` header:
  - Bulk only **adds** (1 to `maxRunCycleAdjustment` each); suspended accounts and staff are skipped and counted.
  - All or nothing: one transaction, up to 10,000 members. The same key again gives nothing twice.
  - Each member gets an ordinary `admin_adjustment` entry (their history and the staff view show it as usual, marked
    "bulk #N" for staff), linked to a row in `run_cycle_batches` (migration 011). Audited once as
    `members.bulk_adjust_run_cycles`.
- `GET /api/me/run-cycles` is the member's own history (no internal reason, no staff identity).

## Starting a run (and the free test run)

Starting a run **uses one run cycle**. It works with or without a membership: anyone with a cycle left can run, so a member
without a membership uses the free sign-up cycle as a test run. What a run does after it starts (steps, GPS, completion,
rewards) is **not defined yet**; this only does the bookkeeping.

- **API for the mobile app:** `POST /api/me/runs` (signed-in session), body `{ "source": "app" }` (the default). Optional
  `Idempotency-Key` header: a retried request with the same key returns the same run and uses no second cycle. Answers
  `200 { runId, runCycles (left), membershipActive, test, repeated }`; `402` when no run cycles are left (the message differs
  for members and non-members); `403` if suspended; `400` for a bad `source`.
- **Website button:** members **without an active membership** see a "Free test run" card (`source: "web"`). It is refused
  for active members so a paid cycle is never used with nothing happening (they run in the app). **Settings → Test run button**
  (`webTestRun`) switches the button off; the app endpoint is unaffected.
- **Race-safe:** the member's row is locked, so simultaneous requests can never use more cycles than the member has.
- **Recorded:** each run is a row in `runs` (source, whether the member had a membership at the time) plus a `-1` entry in
  `run_cycle_entries`, shown in the member's run-cycle history ("Test run started" / "Run started") and in the back office.
- **Not money, and no commission.** Starting a run creates no ledger entry, purchase or commission. Commission is still paid
  only to sponsors with an active membership (**Uplines must be active members to earn** in Commission Config, on by default),
  so a member without a membership earns none, runs or not.
- **One-time top-up (migration 010):** every existing non-staff account with **no run cycles and no run-cycle history at all**
  got one free cycle, recorded as "Free test run cycle". Accounts whose cycles staff removed, buyers, and staff are untouched.

## Alli stars

The promotion defines a star as worth **1 USD** (25 USD package = 30 stars, or 60 for Gold). What exists today is the
**balance only**:

- `users.stars` and `star_entries` (one signed row per change, with the total after it), same design as run cycles.
- **Staff changes.** Member detail, **Adjust stars** (permission `members.stars`; superadmins have it). `POST
  /api/admin/members/:id/stars` takes `{ change, reason, note?, expected? }`: a signed change (not "set to"), a required
  staff-only reason, an optional note shown to the member, `expected` to refuse a stale "set to", and a limit per change
  (`maxStarAdjustment`, Settings, default `100`, low on purpose because a star has a reference value of 1 USD). Audited
  as `member.adjust_stars`.
- **Not money.** No ledger entry, no commission, no revenue, no effect on run cycles.
- **Member view:** the balance, a one-line reference value and `GET /api/me/stars` (no internal reason, no staff identity).
- **Site wording.** `starValue` (Settings, default `1`, `0` hides it) is shown on the landing page and the member card as
  "reference value 1 star = 1 USD", and the member card says stars cannot be redeemed yet.
- **Deliberately not built yet:** nothing awards stars automatically (step counting and the earning rule are missing),
  stars cannot be redeemed, there is no Gold flag, and the landing page does **not** say "30 stars per package" because
  the system does not yet give them. Add those claims only when the system does.

## Withdrawals

```
member requests ──► pending_review ──admin approves──► approved ──worker signs──► sending ──confirmed──► sent
                         │                                 │                         │
                         ├─ member cancels ─► cancelled    └─ admin rejects ─►       └─ reverted / dropped ─► failed
                         └─ admin rejects ──► rejected         rejected
                                     (rejected, cancelled and failed are refunded in full)
```

- **The amount leaves the balance when the request is made**, so the same money can't be spent
  or withdrawn twice. The user receives `amount − fee`, and the fee stays with the platform.
- **Checks on each request:**
  - Withdrawals must be switched on.
  - The amount must be at least the minimum, and the user's withdrawals must stay within the
    24-hour limit.
  - The destination must be a valid address. The USDT contract and ALLI Run's own deposit
    addresses are refused.
- **An admin approves requests.** They can approve up to 200 at once. Requests at or
  below `autoApproveBelow` skip review; it defaults to 0, so every request is reviewed.
- **The payout worker** (`npm run worker:payouts`) is the only process that holds
  `PAYOUT_PRIVATE_KEY`. It sends one withdrawal at a time from a payout wallet that holds only a
  float of USDT, plus BNB for gas:
  - It **saves the signed transaction before broadcasting it**. After a crash or network error
    it re-broadcasts that exact transaction instead of signing a new one, so nobody is paid twice.
  - It waits for `PAYOUT_CONFIRMATIONS` blocks, marks the withdrawal sent, and emails the user a
    BscScan link.
  - A transaction that reverts is refunded. One that can never be mined, because its nonce was
    used by something else, is also refunded, after checking its receipt one last time.
  - If the wallet runs short of USDT or BNB, it stops and reports it at `GET /api/admin/payout`.
- **Topping up:** the client sends USDT and a little BNB from the treasury to the payout wallet.
  Keep the float to what a day or two of withdrawals needs, because it is the only money that
  sits next to a key on the server.

## The member site is the ALLI app

Since the store apps are not out yet, `allirun.allicoin.io` serves the ALLI app itself
([NekoBite/alli-app](https://github.com/NekoBite/alli-app)) built for the web, so members get the
designed app screens in the browser and every screen the app gains reaches the site too.

| Path | What |
|---|---|
| `/`, `/r/<username>` and every app screen (`/run`, `/wallet`, `/account/balance`…) | The app (`web/app`), on this server's `/api` with the usual session cookie |
| `/demo/` | The same app on sample data, tagged "DEMO · sample data", for investor pitches (`web/demo`) |
| `/classic` | The previous single-page member site (`public/classic.html`), kept for now as a fallback |
| `/admin/` | The back office, unchanged |

- **What is live in the app:** sign-in (code, password, Google), the wallet-ready screen, the USDT
  balance, deposits, memberships, extra run cycles, withdrawals, username, password, the team and
  commission, stars balance, and **runs: Start run uses one run cycle** (`POST /api/me/runs` with
  `source: 'app'`). Steps are counted in the browser from the phone's motion sensor.
- **Coming soon in the app:** Garden, Market, quests, the token wallet, stars exchange, NFT shoes,
  the card. Their screens are shown blurred behind a "Coming soon" cover, with nothing tappable.
- **Updating it:** `web/` is build output, committed so the server never needs the app's toolchain.
  On a development machine, with alli-app checked out next to this repo:

  ```bash
  scripts/build-web.sh ../alli-app
  ```

  then commit `web/` and deploy as usual. `web/BUILD` names the alli-app commit it was built from.
  HTML is sent with `cache-control: no-cache`, so members get a new build on their next page load.
- The `webTestRun` setting and its "Start free test run" button only apply to `/classic` now.

## Previous member site design (/classic)

The previous member site (`public/classic.html` + `public/theme.css`) follows the layout and type of the previous
Aura Run app: Orbitron headings and Outfit body text (loaded from Google Fonts). Change the
colours and fonts in the variables at the top of `theme.css` to re-skin everything.

- **Public landing page** (signed out): hero, how it works, membership, referral levels, token,
  FAQ. The price, days, run cycles, commission levels and extra-run price are **read live from the
  settings** (`GET /api/public/info`), so the page can't advertise numbers the system doesn't pay.
- **Onboarding / sign-in** follows the Figma frames: email, code, choose password, enter password, username, wallet ready, with an "Invited by" banner on invite links. Facebook and X buttons from the frames are not built.
- **The wallet** is made in the member's browser (ethers, served from `/vendor/ethers/`). The recovery phrase and private key are shown to the member once and **never sent to the server**; only the public address is saved (`POST /api/me/wallet-ready`), and it pre-fills the withdrawal form. We cannot recover it for them.
- **The signed-in dashboard** keeps all existing features in the new style.
- **Colours and logo:** the palette is the ALLI green (emerald to lime, on a dark green-black
  background), set in the variables at the top of `theme.css`; the back office uses the same green.
  The logo is the ALLI Coin tile in green with an orange "A" mark, in `public/logo.svg` (also used as the favicon).
  To use a different green, change the `142 71% 45%` style values in `theme.css` and the fill in
  `logo.svg`.

### Google sign-in

Off until configured; until then the button is greyed out. To turn it on:

1. In Google Cloud Console, create an **OAuth client ID** of type *Web application* (consent screen scopes: `openid`, `email`).
2. Add this **authorised redirect URI**, exactly: `<PUBLIC_URL>/api/auth/google/callback`, for example `https://alliapp.io/api/auth/google/callback`.
3. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` and restart the web process.

It uses the authorisation code flow with PKCE and only accepts an email Google has verified. A new email creates an account (invite rules apply); an existing email signs in to the same account. **Staff cannot use Google**: they sign in with a password or the emailed code. The flow always runs on the `PUBLIC_URL` host, so a visitor on another domain is sent there first.

## Back office

The back office runs at **`https://admin.allicoin.io/`**, served by the same app.

- **Separate domain:** when `ADMIN_HOST` is set, the back-office page and admin API answer **only** on
  that domain. The member site can't reach them, and the back office can't serve member pages.
  Session cookies are per domain, so a member session never carries into the back office.
- **Sign-in:** staff sign in with an email and a password, or with an emailed 6-digit code (the same screens as
  the member site: email first, then password or code). After a code, staff are offered a password (**Skip** is
  allowed) and are asked again at the next code sign-in. There is no two-factor step, and in this phase there are
  **no password rules and no attempt limit**, so **a weak staff password is a way into the back office**: use a long
  one. Safeguards that do apply: setting or changing a staff password (even the first) needs an emailed code from
  the last 15 minutes, so a stolen session cookie cannot add one; every staff sign-in, by code or password, is
  recorded in the audit log (`staff.signin`); and sessions are per domain, so a member-site session never opens the
  back office. The back office sets passwords through `PUT /api/auth/password`, because that host serves only
  `/api/auth` and `/api/admin`.
- **Roles:** **SUPERADMIN** has full access, including staff, treasury changes and balance
  adjustments. **ADMIN** sees only the areas granted:

  | Permission | Unlocks |
  |---|---|
  | `members.view` | Members list and member detail |
  | `members.manage` | Suspend and restore members |
  | `withdrawals.process` | Approve and reject withdrawals |
  | `finance.view` | Dashboard, commissions, settings history |
  | `commission.edit` | Membership price, duration, run cycles, commission levels |
  | `settings.edit` | Maintenance mode, invite-only sign-up, withdrawal rules |
  | `wallet.view` | Payout wallet, withdrawal queue, treasury |
  | `audit.view` | Admin logs and CSV export |

- **Guards:** a superadmin can't demote or suspend themselves, and the last superadmin can't be
  removed. Every staff action goes to the audit log.
- **Customising:** the page is `public/admin/index.html`, a single file with no build step. The
  colours are CSS variables at the top of the file, and each page is one function listed in `PAGES`.

## Admin

Make the first superadmin from the server shell. They must have signed in once first:

```bash
npm run make-superadmin -- client@example.com
```

Set the treasury once, before launch:

```bash
npm run set-initial-treasury -- 0xClientTreasuryAddress
```

Admin API (`/api/admin/*`, cookie session):

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /me` | any staff | Session info |
| `GET /dashboard?from=&to=` | finance.view | Totals, period financials, daily revenue, payout wallet |
| `GET /members?q=&status=&from=&to=&page=`, `GET /members/:id` | members.view | Member search and detail (ledger, upline, downline) |
| `POST /members/:id/suspend` `{reason}`, `/restore` | members.manage | Suspend or restore an account |
| `POST /members/:id/adjust` `{amount, reason}` | superadmin | Manual balance correction through the ledger |
| `GET /commissions?generation=&from=&to=&q=` | finance.view | Commission history |
| `GET/PUT /settings`, `GET /settings/history` | commission.edit / settings.edit | Changing commission keys needs `commission.edit`, others need `settings.edit` |
| `GET /wallet`, `GET /treasury` | wallet.view | Payout wallet, queue, unswept deposits, treasury |
| `GET/POST /staff`, `PATCH /staff/:id`, `POST /staff/:id/suspend`, `/restore` | superadmin | Staff and permissions |
| `GET /audit`, `GET /audit.csv` | audit.view | Admin logs and export |
| `POST /treasury/challenge` → `POST /treasury/change` | superadmin | Request a change (signature) |
| `POST /treasury/:id/cancel` | superadmin | Cancel during the waiting period |
| `GET /withdrawals?status=pending_review` | withdrawals.process or finance.view | Review queue, with each user's deposit and commission totals |
| `POST /withdrawals/approve` `{ids}` | withdrawals.process | Approve |
| `POST /withdrawals/:id/reject` `{reason}` | withdrawals.process | Reject and refund; the user sees the reason |

Settings shape (`PUT /settings` with `{ "config": …, "note": "…" }`):

```json
{
  "membershipPrice": "25",
  "membershipDays": 30,
  "runCyclesPerMembership": 30,
  "requireActiveMembership": true,
  "commissionLevels": [
    { "type": "percent", "value": "10" },
    { "type": "percent", "value": "5" },
    { "type": "fixed",   "value": "1"  },
    { "type": "fixed",   "value": "0.5" }
  ],
  "withdrawalsEnabled": false,
  "minWithdrawal": "10",
  "withdrawalFee": "0",
  "dailyWithdrawalLimit": "1000",
  "autoApproveBelow": "0",
  "extraRunPrice": "0.8333333",
  "extraRunMaxPerMonth": 300,
  "extraRunCommission": true
}
```

Level 1 is the direct sponsor. Add or remove entries to change the number of generations.
**Commission rates start at 0. Set them before launch.**

## Local development

```bash
npm install
cp .env.example .env        # fill in DB_* and set NODE_ENV=development
npm run migrate
npm start                   # http://localhost:3000. Without SMTP_URL, sign-in codes are printed to the log
npm test                    # needs a MariaDB user that can create the allirun_test database
```

## Deploying on the allicoin.io server (CyberPanel)

1. **Create the site and database.**
   - In CyberPanel, create a website for `allirun.allicoin.io` and issue SSL for it.
   - Create a MariaDB database and user (Databases → Create Database).
2. **Generate the deposit wallet offline.** Run this on a computer that is disconnected from the
   internet, never on the server:
   ```bash
   node -e "import('ethers').then(({HDNodeWallet})=>{const w=HDNodeWallet.createRandom(undefined,\"m/44'/60'/0'\");console.log('SEED (write on paper, keep offline):',w.mnemonic.phrase);console.log('DEPOSIT_XPUB:',w.neuter().extendedKey)})"
   ```
   Only `DEPOSIT_XPUB` goes in `.env`. Whoever holds the seed controls every user's deposits.
3. **Install the code** to a directory outside the docroot, e.g. `/home/allirun.allicoin.io/app`:
   ```bash
   npm ci --omit=dev
   cp .env.example .env    # fill in every value
   npm run migrate
   ```
4. **Create the payout wallet.** Make a fresh wallet used only for payouts, then fund it with a
   small USDT float and about 0.05 BNB for gas. Put its private key in a **separate** env file
   that only the payout worker reads:
   ```bash
   install -m 600 /dev/null .env.payout
   echo 'PAYOUT_PRIVATE_KEY=0x…' >> .env.payout
   ```
5. **Run it with PM2**, as three processes: the web app, the deposit watcher and the payout worker.
   ```bash
   npm i -g pm2
   pm2 start src/server.js --name allirun-web
   pm2 start src/workers/deposits.js --name allirun-deposits
   pm2 start src/workers/payouts.js --name allirun-payouts --node-args="--env-file=.env.payout"
   pm2 save && pm2 startup
   ```
6. **Proxy the site to the app.** In CyberPanel, go to Websites → allirun.allicoin.io →
   vHost Conf and add:
   ```
   extprocessor allirunapp {
     type                    proxy
     address                 127.0.0.1:3000
     maxConns                100
     pcKeepAliveTimeout      60
     initTimeout             60
     retryTimeout            0
     respBuffer              0
   }

   context / {
     type                    proxy
     handler                 allirunapp
     addDefaultCharset       off
   }
   ```
   Then restart LiteSpeed. Keep the existing `/.well-known/acme-challenge` context so SSL
   renewals keep working.

   **Do the same for the back office:**
   - Create a website for `admin.allicoin.io` in CyberPanel and issue its SSL.
   - Add the same `extprocessor` + `context /` block to its vHost Conf, pointing at the same
     `127.0.0.1:3000`.
   - Set `ADMIN_HOST=admin.allicoin.io` in `.env`.
   - Optionally allow only the office's IP addresses on that vhost: Websites →
     admin.allicoin.io → Access Control in CyberPanel, or an `accessControl` block in vHost Conf.
   - **Check the domain isolation after deploying.** It relies on the proxy passing the original
     hostname through:
     ```bash
     curl -s -o /dev/null -w "%{http_code}\n" https://admin.allicoin.io/admin/   # expect 200
     curl -s -o /dev/null -w "%{http_code}\n" https://allirun.allicoin.io/admin/      # expect 404
     ```
     If both return 404, the proxy is replacing the hostname. Add `X-Forwarded-Host` in the
     vhost's proxy settings so the app sees the real domain.
7. **Create the first superadmin and set the treasury** (see Admin above). Then set the
   commission rates. Switch withdrawals on in settings when the payout wallet is funded.

### Updating the app

After the first install, update with `scripts/deploy.sh` on the server, from the app directory (as the user that runs PM2):

```bash
scripts/deploy.sh --dry-run    # show the incoming commits and new migrations; changes nothing
scripts/deploy.sh              # deploy
```

**That is the whole routine: those two commands, and nothing before them.** In particular, **do not run `git pull` by hand first.**
The script fetches and updates the code itself, and the member pages are served straight from disk: after a manual pull the
new pages are live while the database still lacks the migrations and the web process still runs the old code. The pages then
ask for things the server does not have yet, and members get stuck (this happened once: sign-in and password reset froze).
If you did pull by hand, a plain `scripts/deploy.sh` still finishes the job: when the code on disk is already the latest it
looks for migrations the database has not applied and for files newer than the running web process, and only says "Already
up to date" if there are none.

It stops at the first problem, in this order:

1. Refuses if the code on the server has local changes or the update is not a plain fast-forward of `main`.
2. Dumps the database to `~/allirun-backups/` (gzip, owner-only).
3. Pulls, runs `npm ci --omit=dev`, then `npm run migrate`.
4. Restarts `allirun-web` and waits until PM2 reports the **new** process online **and** it answers with its live settings from the database.
5. If `ADMIN_HOST` is set, checks that `/admin/` answers on that host and returns 404 on any other.

If step 3 or 4 fails, the previous code is put back (and the web process restarted on it, with a check that it answers).
**The database is not rolled back**: MariaDB cannot undo a migration, and a failed one may be half applied. The script prints the backup it made. Migrations are written to be additive, so the previous code keeps working after them.

- `--workers` also restarts the deposit watcher and the payout worker. They are left alone by default; the script prints a note when code they load changed. The payout worker saves each signed transaction before broadcasting, so restarting it between sends is safe.
- `--force` runs every step even when nothing looks out of date (for example to re-run a migration that failed and was fixed by hand). **The first time ever**, the server does not have the script yet, so run `git pull origin main && scripts/deploy.sh --force`; after that, never pull by hand.
- When the code was already updated by hand there is **no earlier version to roll back to**, and the script says so.
- `--no-backup` skips the dump. Settings: `DEPLOY_BRANCH`, `PM2_WEB`, `PM2_DEPOSITS`, `PM2_PAYOUTS`, `BACKUP_DIR` (see `scripts/deploy.sh --help`). It needs `mysqldump` (the MariaDB client) on the server.
- Old backups are never deleted by the script; prune `~/allirun-backups/` yourself.

### Serving alliapp.io as well

The same app answers on a second domain. The DNS **A record for `alliapp.io` must point at this server**.
Then:

1. **In CyberPanel**, create a website for `alliapp.io` (and `www.alliapp.io` if wanted) and issue its SSL.
2. **Proxy it to the app.** In the new site's vHost Conf, add the same `extprocessor` and `context /` block
   as step 6 (pointing at `127.0.0.1:3000`), keep the `/.well-known/acme-challenge` context, then restart LiteSpeed.
3. **Set the public address.** In `.env`, set `PUBLIC_URL=https://alliapp.io`, then restart the web process:
   ```bash
   pm2 restart allirun-web
   ```
   `PUBLIC_URL` builds the invite links, so links created from now on use `alliapp.io`. Existing
   `allirun.allicoin.io/r/<username>` links keep working on any host, so nothing is lost.
4. **Leave `ADMIN_HOST=admin.allicoin.io` as it is.** The back office stays on its own host, and
   `alliapp.io` serves only the member site, so `/admin/` returns 404 there.
5. **Check it:**
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" https://alliapp.io/            # expect 200
   curl -s -o /dev/null -w "%{http_code}\n" https://alliapp.io/admin/      # expect 404
   curl -s -o /dev/null -w "%{http_code}\n" https://admin.allicoin.io/admin/  # expect 200
   ```

Members signed in on one domain are signed in again on the other, because session cookies are per domain.
Sign-in emails still come from `MAIL_FROM`; change it to an `alliapp.io` address only once that address is set up.

### Before taking real money

- **Do a dry run on BNB Chain testnet** first, with `CHAIN_ID=97`, a testnet RPC, and a test
  token as `USDT_ADDRESS`. Go through deposit, membership, commission and withdrawal end to end.
  The chain code is covered by tests against a simulated chain and its signing has been checked
  offline, but it hasn't yet run against a real network.

- Run the full flow with a small real deposit, e.g. 26 USDT:
  1. Sign up through an invite link.
  2. Deposit.
  3. Check the deposit is credited.
  4. Buy a membership.
  5. Check the sponsor's commission.
- Back up the database daily. The ledger is the record of what every user is owed.

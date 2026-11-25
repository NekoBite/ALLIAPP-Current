# ALLI APP platform: project specification

| | |
|---|---|
| Repository | NekoBite/ALLIAPP-Current (this repo): the production back end, back office and member-site host |
| Companion | [NekoBite/alli-app `docs/project-spec.md`](https://github.com/NekoBite/alli-app/blob/main/docs/project-spec.md): the client app and its web build |
| Version | 1.0, written 24 November 2026 against `main` at the merge of PR #65 |
| Status | The platform is live on alliapp.io. Garden, Market, NFT shoes, the on-chain token wallet and the card are **not built** (section 10) |

This document says **what the platform must do and why**, in numbered requirements that can be tested.
[`README.md`](../README.md) says how each part works and how to run, deploy and operate it, and goes into detail this
spec only summarises. [`docs/handoff/live-site.md`](handoff/live-site.md) is the working note for whoever builds next.
When code and this spec disagree, one of them is wrong: fix it and add a line to the change log (section 14).

Requirement IDs (`AUTH-1`, `WAL-3`, and so on) are stable. Refer to them in commits, tests and incident reports.

---

## 1. Purpose and scope

ALLI APP is a membership and referral platform built around a walking game. Members:

1. sign up with an email (or Google), optionally under a sponsor's invite link;
2. hold a **custodial USDT balance** on BNB Smart Chain, funded by deposits to a personal deposit address;
3. buy a **membership** (default 25 USDT for 30 days) that unlocks run cycles and team commission;
4. walk or run in the app, earning **stars** (one reward per 200 steps) that swap for **ALLI** at a staff-set price;
5. hold **ALLI** inside the platform (from stars or deposited), and withdraw USDT or ALLI to a wallet they control
   elsewhere;
6. earn **instant, multi-generation commission** in USDT when people in their team buy a membership.

Staff run all of it from a back office on a separate domain.

**In scope:** everything in sections 4 to 9. **Out of scope today:** section 10.

**Business context.** ALLI APP continues the AURA RUN programme, whose vendor is gone. Its members keep their team and
shoe tier through the old-account move (LEG-1 to LEG-6); old balances and old wallets do not carry over (DEC-6).

---

## 2. Users and roles

| Actor | What they do | Notes |
|---|---|---|
| **Visitor** | Reads the landing page, opens an invite link `/r/<username>` | No account; the invite is held through sign-up |
| **Member** | Everything in section 4 except back office | One account per email. Suspendable |
| **Sponsor** | A member whose invite link or position in the tree places another member | Earns commission while their membership is active |
| **Staff: ADMIN** | Back office areas granted by permission | Permissions in ADM-2 |
| **Staff: SUPERADMIN** | Everything, including staff, treasury, balance adjustments and moving funds to the treasury | At least one must always exist |
| **Treasury worker** | The only process holding the hot wallet key and the deposit seed | Not a person; see section 8 |
| **Client (the business owner)** | Owns the treasury wallet (watch-only here), sets commission and prices | Decisions listed in section 11 |

---

## 3. System context

```
 Browser / phone app ──► alliapp.io (member site + /api)  ──┐
                                                           ├──► MariaDB  (the ledger)
 Staff browser ──► admin.allicoin.io (/admin + /api/admin) ─┘        ▲
                                                                     │
        allirun-web (Fastify 5)      allirun-deposits (watcher)      │
        ─ API, back office,          ─ credits USDT and ALLI ────────┤
          member-site files            transfers to deposit          │
        ─ derives deposit              addresses once confirmed      │
          addresses from the xpub                                    │
                                     allirun-payouts (treasury worker)
                                     ─ pays withdrawals, sends gas, sweeps
                                       deposits, moves funds to treasury
                                     ─ the ONLY holder of PAYOUT_PRIVATE_KEY
                                       and DEPOSIT_MNEMONIC
                                                    │
                                                    ▼
                           BNB Smart Chain (RPC / WebSocket), SMTP, Google OAuth
```

| Component | Technology | Source |
|---|---|---|
| Web app, API, back office host | Node 22+, Fastify 5, plain JS (ESM) | `src/app.js`, `src/routes/`, `src/services/` |
| Database | MariaDB through mysql2; migrations `001` to `022` | `migrations/`, `src/migrate.js` |
| Deposit watcher | Node process, `eth_getLogs` plus live WebSocket | `src/workers/deposits.js`, `src/services/deposits.js`, `liveDeposits.js` |
| Treasury worker | Node process with the keys | `src/workers/payouts.js`, `src/services/payouts.js`, `sweeps.js`, `hotwallet.js` |
| Member site | The alli-app Expo web build, committed as `web/app` (and `web/demo`) | `web/`, built by `scripts/build-web.sh` |
| Previous member site | One HTML page at `/classic` | `public/classic.html` |
| Back office | One HTML file, no build step | `public/admin/index.html` |
| Process manager | PM2: `allirun-web`, `allirun-deposits`, `allirun-payouts` | README, "Deploying" |
| Hosting | CyberPanel / LiteSpeed proxying to `127.0.0.1:3000` | README, "Deploying" |

**Domains.** `alliapp.io` is the member site (`PUBLIC_URL`). `allirun.allicoin.io` still works. `admin.allicoin.io`
(`ADMIN_HOST`) serves only the back office and `/api/auth` and `/api/admin`; the member domains return 404 for `/admin/`.

**Run exactly one web process**: the e-mail outbox and some rate limits assume it.

---

## 4. Functional requirements

### 4.1 Sign-in and accounts

- **AUTH-1** One email field decides the path. A member with a password goes to the password screen; everyone else
  receives a 6-digit code by e-mail (`/api/auth/start`, `/request-code`, `/verify`).
- **AUTH-2** After a code sign-in the member may choose a password or skip; it is offered again at the next code sign-in.
  "Forgot password" e-mails a code and then asks for a new password.
- **AUTH-3** Google sign-in uses the authorisation-code flow with PKCE and accepts only an e-mail Google has verified. A
  new e-mail creates an account (invite rules apply); an existing e-mail signs in to the same account.
- **AUTH-4** Sessions are an httpOnly `sid` cookie on the web. The native app sends `X-Alli-Client: app` at sign-in,
  receives a bearer token in the body, and sends `Authorization: Bearer` afterwards. The token never appears in a body
  for web clients. Native Google sign-in returns through `alli://auth?c=<one-time code>` and a PKCE exchange
  (`POST /api/auth/app/exchange`); codes live two minutes and work once.
- **AUTH-5** Staff cannot use Google. A staff password may only be set or changed with an e-mailed code from the last
  15 minutes. Every staff sign-in is written to the audit log (`staff.signin`).
- **AUTH-6** Suspending a member or changing a password ends their sessions, cookie or bearer alike.
- **ACCT-1** A username is chosen once after sign-up, is unique ignoring case, and is the member's invite link
  `/r/<username>`.
- **ACCT-2** A new member's sponsor is set at sign-up from the invite link. With no valid invite they are placed under
  the **default sponsor** (a setting). With invite-only sign-up on, a valid invite is required.
- **ACCT-3** Every sponsor change is recorded (`sponsor_changes`: `invite`, `default`, `legacy` or `manual`). A sponsor
  set by `npm run set-sponsor` is never replaced automatically. A change that would create a loop is refused.
- **ACCT-4** `GET /api/me` always reports `onboarded: true` (DEC-1).
- **ACCT-5** Every new account receives `signupRunCycles` free run cycles once (default 1; 0 turns it off), in the same
  transaction that creates the account, for both e-mail and Google sign-up.

### 4.2 Wallets, addresses and deposits

- **WAL-1** Every member has exactly one **deposit address**, derived on the server from the account-level xpub at
  `m/44'/60'/0'/0/<user id>` and stored in `users.deposit_address`. User ids are never reused, so an address is never
  handed to someone else.
- **WAL-2** The web server holds only the **xpub**. Deriving an address from an extended *private* key is refused
  (`src/lib/wallet.js`). Spending keys never exist in the web process.
- **WAL-3** The platform does **not** create, show or store a self-custody wallet for members on the live site
  (DEC-1). No screen presents any address other than the deposit address as the member's own wallet.
- **WAL-4** Every client surface that shows an address under a "wallet", "deposit" or "receive" label shows the deposit
  address, and the label tells the member that USDT and ALLI sent to it are credited to their balance.
- **WAL-5** A withdrawal destination is always entered or pasted by the member. Clients must not pre-fill it from
  stored data (the legacy `users.wallet_address`, if present, is not a pre-fill source).
- **WAL-6** `users.wallet_address` is kept for members who already have one, shown to staff on the member page with its
  on-chain ALLI (`GET /api/me/alli-wallet`, `src/lib/chainReader.js`), and **never credited**. It is a support aid only.
- **WAL-7** The set of addresses the deposit watcher credits is exactly the set of members' deposit addresses.
  Tokens sent anywhere else are not credited and cannot be recovered by the platform.
- **DEP-1** The watcher credits a USDT or ALLI `Transfer` to a deposit address once, after `DEPOSIT_CONFIRMATIONS` blocks, as one
  row per transaction and log index (`deposits`, `alli_deposits`) and one ledger entry. A second sighting changes nothing.
- **DEP-2** USDT and ALLI are watched in one `eth_getLogs` / `eth_subscribe` call (an address list). Where no ALLI
  contract is configured, only USDT is watched.
- **DEP-3** Deposits credit the member's USDT balance (`balances.available`, backed by `ledger_entries`) or ALLI balance
  (`users.alli_balance`, backed by `alli_entries`) and send the member a notice and an e-mail.
- **DEP-4** Staff with `deposits.credit` can credit a deposit the watcher missed by transaction hash (Dashboard, "Credit a
  missed deposit"; `npm run credit-deposit`). It previews first, applies the same confirmation and deposit-address rules,
  is audited, and never credits the same transfer twice.
- **DEP-5** The deposit address page tells members to send **only** USDT or ALLI on BNB Smart Chain (BEP-20) to it.

### 4.3 Membership, purchases and commission

- **MEM-1** A membership is bought from the USDT balance in **one database transaction**: debit the price, extend the
  membership (time stacks), add run cycles (`shoeTiers[tier].runsPerRenewal`), and credit every eligible sponsor. All of
  it happens or none of it does. A balance never goes negative, including under double-clicks and concurrent requests.
- **MEM-2** Extra run cycles can be bought on top of an active membership at `extraRunPrice` each (default 0.8333333
  USDT), at most `extraRunMaxPerMonth` per calendar month (default 300). They pay commission on **percent** levels only.
  Run cycles never expire.
- **COM-1** Commission is configured per generation as `percent` (of the price) or `fixed` (USDT). Level 1 is the direct
  sponsor. The number of generations is the length of the list.
- **COM-2** Commission is credited **instantly** to each sponsor's USDT balance inside the buyer's transaction. No
  on-chain transfer happens per commission.
- **COM-3** With `requireActiveMembership` on, a sponsor whose membership has lapsed is **skipped**. By default their
  share is not passed up and nothing is booked; they receive a "you missed X USDT" notice.
- **COM-7** With `rollupCommission` also on (off by default), the next active upline **takes the place** of a skipped
  sponsor: the first active upline is paid the Gen 1 rate, the next the Gen 2 rate, and so on, until every level is paid or
  the chain ends. Nobody is paid twice and the total never exceeds what the levels add up to (COM-4). The commission row
  records `rolled_from_id`, the lowest skipped sponsor the payee moved up past. It applies to purchases made after the
  setting is saved. `npm run rollup-purchase` corrects an earlier purchase the same way: it cancels what an upline was
  overpaid (taken back from their balance, audited) and pays any shortfall.
- **COM-4** Settings validation refuses any configuration that would pay out more commission than the price, and the
  purchase re-checks before it commits.
- **COM-5** Each purchase records the settings version it used, and each commission row records its rule
  (`percent:10`, `fixed:1`). A later change never rewrites history.
- **COM-6** Commission rates start at **0**. They must be set before launch (section 11, OPEN-1).
- **MON-1** Every balance update casts amounts to an exact decimal in SQL. `balances.available` equals the sum of that
  member's `ledger_entries`, and tests check it with amounts such as 0.1, 0.2 and 50.01.
- **MON-2** Amounts are decimal strings in the API and exact decimals in the database. Floating point is never used for
  money.

### 4.4 Runs, stars and ALLI

- **RUN-1** A run needs at least one run cycle to **start** but uses none. One run is open at a time: starting a new
  one pays the earlier one first (with the steps it last saved).
- **RUN-2** A run saves its steps at checkpoints (about every 30 s) and is paid once, at finish. Every
  `stepsPerReward` steps (200) is one reward, which uses one run cycle and pays `starsPerReward` stars. Rewards are
  limited by the run cycles held and by `dailyStarLimit` (UTC day, 0 = none). Leftover steps are kept in
  `users.step_carry` for the next run.
- **RUN-3** Shoe tier sets the reward. Defaults: Leather 1 star, Silver 1 star, Gold 2 stars per reward; run cycles
  added per membership: Leather 1, Silver 30, Gold 30. An active membership earns Silver; an active membership plus
  `goldDirectReferrals` (5) direct referrals on Silver or better earns Gold. Staff can also set a tier by hand (reason
  required, audited). An inactive tier cannot start runs.
- **RUN-4** `maxStepsPerMinute` caps credited steps by run duration. **0 means no limit**, the setting since migration 013.
- **RUN-5** Running creates no purchase, ledger entry or commission. Run and swap routes are rate-limited **per member
  session**, not per IP, because runners share mobile-network IPs.
- **STAR-1** Stars are integers (`users.stars`, `star_entries`, one signed row per change with the total after it).
  Staff with `members.stars` may adjust them (reason required, bounded by `maxStarAdjustment`, audited).
- **STAR-2** A swap (`POST /api/me/stars/swap`, `Idempotency-Key` required) converts whole stars, at least `swapMinStars`,
  into `stars × starValue ÷ alliPriceUsdt` ALLI. It is closed until staff set `alliPriceUsdt` above 0 and turn
  `swapEnabled` on.
- **ALLI-1** A member's ALLI balance (`users.alli_balance`) is the sum of ALLI from swaps, ALLI deposited to the deposit
  address, legacy imports, withdrawals and reversals (`alli_entries`). Clients show one total, with "from stars" and
  "deposited" underneath.
- **ALLI-2** With `freeTierWithdrawals` off, a member who never bought a membership may withdraw only ALLI they
  deposited themselves; ALLI from stars stays until they are a member.
- **ALLI-3** There is **no direct staff adjustment of a member's ALLI balance**. Staff can adjust stars (STAR-1) and the
  USDT balance (ADM-3), and credit a missed deposit (DEP-4). See OPEN-3.

### 4.5 Withdrawals

- **WDR-1** USDT and ALLI withdrawals share one flow: `pending_review → approved → sending → sent`, with `rejected`,
  `cancelled` and `failed` refunded in full.
- **WDR-2** The amount leaves the balance when the request is made. The member receives `amount − fee`; the fee stays
  with the platform.
- **WDR-3** Each request is checked: withdrawals switched on; amount at least the minimum; the 24-hour limit; a valid
  address; and not the USDT contract or one of ALLI APP's own deposit addresses.
- **WDR-4** Every request waits for staff review unless it is at or below `autoApproveBelow` (default 0, so all are
  reviewed). ALLI withdrawals are never auto-approved. Staff approve up to 200 at once or reject with a reason the
  member sees.
- **WDR-5** The payout worker pays one withdrawal at a time. It **saves the signed transaction before broadcasting** and
  re-broadcasts that exact transaction after a crash, so no one is paid twice. It waits `PAYOUT_CONFIRMATIONS`, marks
  the withdrawal sent and e-mails a BscScan link. A reverted or un-minable transaction is refunded after a last receipt
  check. If the hot wallet is short of USDT or BNB the worker stops and reports it (`GET /api/admin/payout`).
- **WDR-6** With `freeTierWithdrawals` off, a member who never bought a membership may withdraw only USDT they deposited
  themselves, less what they withdrew and spent.

### 4.6 Hot wallet, treasury and sweeping

- **TRE-1** There are two wallets. The **hot wallet** (its key in `.env.payout`, read only by `allirun-payouts`) pays
  withdrawals and all BNB gas and receives swept deposits. The **treasury** is the client's own wallet, **watch-only**
  here: only its address is stored.
- **TRE-2** The first treasury address is set once by a superadmin (typed twice) or on the command line. Any later
  change needs a superadmin, a signature from the new wallet, a 24-hour wait, e-mail alerts to every superadmin, and can
  be cancelled during the wait.
- **TRE-3** "Move to treasury" (USDT, BNB or ALLI) is requested by a recently signed-in superadmin, **always goes to the
  current treasury address** (no address is typed), e-mails every superadmin, and can be cancelled while waiting. The
  worker refuses a move that would leave less USDT than approved withdrawals need, or less than `PAYOUT_MIN_BNB`.
- **TRE-4** Below `hotWalletAlertBnb` (default 0.02 BNB) every superadmin is e-mailed once and the page turns red; it
  re-arms when the wallet is topped up.
- **SWP-1** The worker sweeps deposit addresses into the hot wallet, oldest first, when no withdrawal needs the hot
  wallet and the address holds at least `SWEEP_MIN_USDT` (1) or `SWEEP_MIN_ALLI` (1). USDT goes first, then ALLI.
- **SWP-2** If the address has too little BNB, the hot wallet first sends exactly the transfer cost plus
  `SWEEP_GAS_BUFFER_PERCENT` (20%) and waits for it to confirm. The address signs with its key from the deposit seed.
- **SWP-3** Sweeping stays off unless the seed produces exactly the addresses of `DEPOSIT_XPUB`, and stops if a member's
  stored deposit address is not the one the seed gives. A failed sweep is retried up to `SWEEP_MAX_ATTEMPTS`, then waits
  for staff.
- **SWP-4** The hot wallet signs one thing at a time (withdrawal, gas transfer, treasury move), so two never share a
  nonce. Sweeping never changes a member's balance; balances are the ledger's.

### 4.7 Old AURA RUN accounts

- **LEG-1** Staff import an archive read from the old admin panel (`members.legacy`). Importing moves nothing.
- **LEG-2** After sign-up, and once for members already signed in, the app asks "Were you an AURA RUN member?". A member
  with the **same e-mail** moves their account at once (`legacyAutoClaim`; also when the old panel did not mark it
  verified, `legacyAutoClaimUnverified`), unless the archive lacks that account's profile page.
- **LEG-3** A member with another e-mail sends what they remember; staff see one button per request: **Approve & move**
  (certain match), **Check & move** (likely) or **Ask for details**. A move is one transaction, once per old account and
  once per member.
- **LEG-4** What moves: the **team** (sponsor and downline) and the **shoe tier**. What does not: old balances (ALLI and
  USDT) and the old wallet (DEC-6). Silver and Gold accounts receive `legacyFreeMembershipDays` (30) of membership,
  with no money moved and no commission paid.
- **LEG-5** Sponsor and team changes touch only members the system placed (no sponsor, the default sponsor, or an
  earlier move). A sponsor a member chose with someone else's invite link is never replaced.
- **LEG-6** Every move, message, import and rejection is audited.

### 4.8 Notifications and announcements

- **NTF-1** Members see notices under the bell and, for most, by e-mail (HTML with a plain-text version). The notice
  kinds and which e-mails are always sent are tabled in the README, "Notifications and emails". Optional e-mails can be
  turned off by the member; the notice stays.
- **NTF-2** Staff with `notifications.send` send announcements to all members, active or inactive members, or one
  member, after a preview of how many it reaches.
- **NTF-3** E-mails wait in `email_outbox` and are sent in the background, `EMAIL_BATCH` (20) every `EMAIL_POLL_MS`
  (5000), three tries each. Without `SMTP_URL` they are written to the log.

### 4.9 Back office

- **ADM-1** The back office is served only on `ADMIN_HOST`. Member-site sessions never open it, and its sessions never
  open the member site.
- **ADM-2** Permissions: `members.view`, `members.manage`, `members.run_cycles`, `members.stars`, `members.legacy`,
  `withdrawals.process`, `finance.view`, `commission.edit`, `settings.edit`, `wallet.view`, `deposits.credit`,
  `notifications.send`, `audit.view`. SUPERADMIN has all of them plus staff management, treasury and balance
  adjustment. A superadmin cannot demote or suspend themselves, and the last superadmin cannot be removed.
- **ADM-3** Staff can adjust a member's USDT balance (superadmin only, reason required, through the ledger), run cycles
  (a number to add or remove, reason required, bounded by `maxRunCycleAdjustment`, optimistic `expected` check; in bulk
  up to 10,000 members, all or nothing, idempotent) and stars (STAR-1).
- **ADM-4** Every staff action is written to the audit log, which can be exported as CSV (`audit.view`).
- **ADM-5** Settings are versioned. Each change records who, when, what and an optional note, and keeps the history.
  Maintenance mode, invite-only sign-up and member suspension are available.
- **ADM-6** The dashboard reports revenue as memberships + extra runs + withdrawal fees, by source, plus ALLI held,
  deposited, withdrawn, swept and swapped. ALLI withdrawal fees are reported in ALLI, not in USDT revenue.

### 4.10 Member site and clients

- **SITE-1** `/` serves the alli-app web build (`web/app`) against this server's `/api`; `/demo/` serves the same app on
  sample data, tagged DEMO; `/classic` serves the previous single page; `/admin/` serves the back office.
- **SITE-2** `web/` is build output, committed so the server needs no app toolchain. `web/BUILD` names the alli-app
  commit it came from. Rebuild with `scripts/build-web.sh ../alli-app`, which refuses an app checkout with uncommitted
  changes.
- **SITE-3** The landing page and `/api/public/info` read price, days, run cycles, commission levels and extra-run price
  **live from settings**, so no page can advertise a number the system does not pay.
- **SITE-4** Each member list (team, history, withdrawals, run cycles, stars) loads on its own. One that fails shows
  "Couldn't load this list. Try again"; an account that cannot load shows "We couldn't load your account" with Try again
  and Sign out. A 401 shows the landing page; maintenance mode shows its own screen.

---

## 5. Configurable numbers (defaults)

Edited in the back office; versioned and audited (ADM-5). Source: `src/services/settings.js`.

| Setting | Default | Meaning |
|---|---|---|
| `membershipPrice`, `membershipDays` | 25 USDT, 30 days | Price and length of a membership |
| `runCyclesPerMembership` | 30 | Used with the shoe tier's `runsPerRenewal` |
| `commissionLevels` | none until set | Per generation: `percent` or `fixed` |
| `requireActiveMembership` | on | Sponsors must be active to earn (COM-3) |
| `rollupCommission` | off | Active uplines take the place of lapsed sponsors (COM-7) |
| `extraRunPrice`, `extraRunMaxPerMonth`, `extraRunCommission` | 0.8333333, 300, on | Extra run cycles |
| `signupRunCycles` | 1 | Free run cycles at sign-up |
| `shoeTiers` | see RUN-3 | Steps and stars per reward, daily star limit, cycles per renewal, active |
| `goldDirectReferrals` | 5 | Direct referrals needed for Gold |
| `maxStepsPerMinute` | 0 | 0 = no limit |
| `starValue`, `alliPriceUsdt`, `swapEnabled`, `swapMinStars` | 1, 0, off, 1 | Star to ALLI swap (closed until priced) |
| `withdrawalsEnabled`, `minWithdrawal`, `withdrawalFee`, `dailyWithdrawalLimit`, `autoApproveBelow` | off, 10, 0, 1000, 0 | USDT withdrawals |
| `alliWithdrawalsEnabled` (+ min, fee, limit in ALLI) | off | ALLI withdrawals |
| `freeTierWithdrawals` | on | Whether non-members may withdraw credit they did not deposit |
| `hotWalletAlertBnb` | 0.02 | Low-gas alert |
| `legacyAutoClaim`, `legacyAutoClaimUnverified`, `legacyFreeMembershipDays` | on, on, 30 | Old-account move |
| `webTestRun` | on | Free test run button on `/classic` |
| `maxRunCycleAdjustment`, `maxStarAdjustment` | 300, 100 | Largest single staff adjustment |

Environment (`.env`, `.env.payout`): see `.env.example` and the README for `DB_*`, `PUBLIC_URL`, `ADMIN_HOST`,
`APP_SECRET`, `DEPOSIT_XPUB`, `BSC_RPC_URL`, `BSC_WS_URL`, `CHAIN_ID`, `USDT_ADDRESS`, `ALLI_ADDRESS`,
`DEPOSIT_CONFIRMATIONS`, `PAYOUT_CONFIRMATIONS`, `PAYOUT_MIN_BNB`, the `SWEEP_*` limits, `TREASURY_CHANGE_DELAY_HOURS`,
`TREASURY_ALERT_EMAILS`, `SMTP_URL`, `MAIL_FROM`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and (treasury worker only)
`PAYOUT_PRIVATE_KEY` and `DEPOSIT_MNEMONIC`.

---

## 6. Data model

Migrations are additive and numbered. The ledgers are append-only: a balance is always the sum of its entries.

| Domain | Tables (migration) |
|---|---|
| Accounts, sessions | `users` (roles and permissions are columns of it), `login_codes`, `sessions`, `app_sign_in_codes` (001, 006, 007, 019) |
| USDT ledger, purchases, commission | `ledger_entries`, `balances`, `purchases`, `commissions` (001, 004) |
| Deposits | `deposits` (001), `alli_deposits` (021), `worker_state` |
| Withdrawals | `withdrawals` (002, 018) |
| Settings and audit | `config_versions` (versioned settings), `audit_log` (003) |
| Run cycles | `run_cycle_entries` (008), `run_cycle_batches` (011) |
| Stars, ALLI | `star_entries`, `alli_entries` (009, 021) |
| Runs | `runs` (010, 012, 013), `users.step_carry` |
| Old accounts | `legacy_imports`, `legacy_members`, `legacy_commissions`, `legacy_requests`, `legacy_request_messages` (014, 020) |
| Sponsors | `sponsor_changes` |
| Sweeps, treasury | `sweeps` (015, 022), `hot_wallet_transfers`, `treasury_challenges`, `treasury_changes` (016) |
| Notifications | `notifications`, `broadcasts`, `email_outbox` (017) |

Garden v2 migrations start at **023**.

---

## 7. External interfaces

| Interface | Notes |
|---|---|
| Member API `/api/auth/*`, `/api/me/*`, `/api/public/info` | Cookie or bearer session; `Idempotency-Key` on money-moving calls; per-member rate limits |
| Admin API `/api/admin/*` | Cookie session on `ADMIN_HOST` only; table of endpoints in the README, "Admin" |
| BNB Smart Chain | RPC and WebSocket (`BSC_RPC_URL`); USDT and ALLI as BEP-20 contracts; mainnet chain 56, testnet 97 |
| ALLI token | `0x823FD06ADaA5588140552C50e453885d35a5A1Fd` (ALLICOIN, BEP-20) |
| E-mail | SMTP (`SMTP_URL`, `MAIL_FROM`) |
| Google | OAuth 2.0 web client, redirect `<PUBLIC_URL>/api/auth/google/callback` |

---

## 8. Non-functional requirements

**Security**
- **SEC-1** The web process never holds a spending key (WAL-2). Only `allirun-payouts` reads `PAYOUT_PRIVATE_KEY` and
  `DEPOSIT_MNEMONIC`, from `.env.payout` (`chmod 600`, backed up offline).
- **SEC-2** The deposit seed is generated offline and written down; only the xpub is on the server.
- **SEC-3** The treasury is protected as in TRE-2 and TRE-3, so a stolen admin session cannot send funds anywhere else.
- **SEC-4** Back-office and member sessions are isolated by domain (ADM-1). The deploy script checks that `/admin/` is
  404 on member hosts.
- **SEC-5** Money-moving calls are idempotent and race-safe (MEM-1, WDR-5, STAR-2). Bulk and manual changes carry a
  reason and an audit entry.
- **SEC-6** Secrets never appear in logs, the repo or chat. The old AURA RUN archive holds personal data and stays out
  of chat and git.
- **SEC-7 (accepted risk)** In this phase there are **no password rules and no attempt limit**, for members and staff.
  A weak staff password is a way into the back office (OPEN-5).

**Integrity and reliability**
- **REL-1** The ledger is the record of what each member is owed. Back it up daily; `scripts/deploy.sh` also dumps the
  database before every deploy.
- **REL-2** Deploys use `scripts/deploy.sh` only (dry run first). It fast-forwards `main`, backs up, installs, migrates,
  restarts, verifies the new process answers with live settings, and rolls the code back on failure. The database is
  not rolled back, so migrations must stay additive.
- **REL-3** Workers survive crashes without double payment (WDR-5, SWP-4).

**Operability**
- **OPS-1** The back office shows both wallets' BNB, USDT and ALLI, unswept deposits, sweep history, gas spent, the
  worker's last message and alerts (TRE-4).
- **OPS-2** `npm run reset-for-launch` clears member accounts before launch as a dry run unless `--confirm`, and refuses
  while a removed member would strand USDT, ALLI, a withdrawal or an unswept deposit.

**Privacy**
- **PRIV-1** A new member's e-mail is masked in the sponsor's notice, and old-team stand-ins show a masked old e-mail.
  The team tree (`GET /api/me/downline`) exposes opaque keys, never internal ids or e-mails.

---

## 9. Decisions

| ID | Decision | Why | Date |
|---|---|---|---|
| DEC-1 | **No self-custody wallet is created for members on the live site.** The sign-up "Your wallet is ready" screen, its recovery phrase and private key, and the token-wallet preview are removed. | Members were given an address only they could control, in a site with no way to use it. Nothing credited tokens sent there; a member who sent ALLI to it without saving the phrase lost it. See Incident 2026-11-24 below. | 24 Nov 2026 |
| DEC-2 | **USDT is custodial.** Members hold a balance on the server; deposits go to per-member addresses from an xpub; withdrawals come from a hot wallet. | The live AURA RUN system works this way and members expect it. | Nov 2026 |
| DEC-3 | **ALLI inside the platform is a balance, too.** ALLI deposited to the deposit address and ALLI from stars share one balance and are swept like USDT. | One mental model for members; one custody model. | 24 Nov 2026 |
| DEC-4 | **Commission is instant and in USDT**, with no roll-up past a lapsed sponsor. | Matches the live AURA RUN rules. | Nov 2026 |
| DEC-5 | **Steps, not GPS, judge a run.** No step limit per minute (0). | The client prefers an easy game; people on treadmills must not be penalised. | Nov 2026 |
| DEC-6 | **Old AURA RUN balances and wallets do not move.** Team and shoe tier do. | The old vendor held those keys and is gone. | Nov 2026 |
| DEC-7 | **The web build is the member site until the store apps ship.** | The store release waits for the DUNS number. | Nov 2026 |

### Incident 2026-11-24: ALLI sent to the sign-up wallet

A member sent ALLI to the address shown as "Your wallet" (0xd97E…8ae3) instead of her deposit address (0x4a25…Cd03). The
watcher never looks at that address, and she had not saved the recovery phrase, which was shown once and kept nowhere.

- **Root cause.** The live site created a browser-made wallet at sign-up (`Wallet.createRandom()`, ethers 6.17.0,
  128 bits from the browser's `crypto.getRandomValues`, BIP-39, path `m/44'/60'/0'/0/0`), saved only its address, and the
  Wallet tab showed that address with a Copy button beside the Deposit button. The screen came from the app's wallet
  design, whose custody model was never decided (`alli-app/README.md`, "Key custody"); the browser variant was the only
  place a key was ever generated, and nothing on the site could sign with it.
- **Fix.** Merged 24 Nov 2026: alli-app #62 and #63, ALLIAPP-Current #63 and #64 (WAL-3 to WAL-6, ACCT-4).
- **Recovery.** Possible only from the member's recovery phrase or private key, in whole or in part. The platform holds
  no key for that address.
- **Requirements this created.** WAL-3 to WAL-7, ALLI-3. Open items: OPEN-2 and OPEN-3.

---

## 10. Not built

| Item | State |
|---|---|
| Garden (staking trees, fruit, Garden referral) | Designed: [`garden-design.md`](garden-design.md) here and `alli-app/docs/garden-staking-design.md`. No code. Migrations start at 023 |
| Market, quests, tournaments, NFT shoes, Gold position purchase | Not built. Shoe tier changes by membership, referrals or staff |
| On-chain token wallet in the app | Not on the live site (DEC-1). The app's wallet code is a placeholder with signing stubbed; the custody model (custodial, self-custody, MPC or WalletConnect) is undecided |
| ALLI card | Waitlist only; no issuer chosen |
| Native apps in the stores | Waiting on DUNS; `alli-app/docs/handoff/native-apps.md` |
| Staking records for any member | Depends on Garden |
| Staff adjustment of a member's ALLI balance | Does not exist (ALLI-3) |

---

## 11. Open decisions for the client

- **OPEN-1** **Commission rates.** They start at 0. Which levels, which generations, percent or fixed?
- **OPEN-2** **Members' ALLI at the old sign-up wallets.** Which members hold ALLI, USDT or BNB at their
  `users.wallet_address`? Read the balances of every non-null address and contact members who hold value. Decide whether
  to offer any goodwill credit, from which funds, and with what record.
- **OPEN-3** **A staff tool to credit ALLI** to a member (a reasoned, audited ALLI adjustment), or a decision to keep
  using stars. Needed for any goodwill credit in ALLI and for a staking right once Garden exists. A temporary staking
  right for the member in the incident above has been agreed in principle; its amount, source, term and what happens when
  the wallet is recovered are not yet defined, and nothing records it in the system.
- **OPEN-4** **ALLI price and swap.** `alliPriceUsdt` is 0 and `swapEnabled` is off, so stars cannot be swapped yet.
- **OPEN-5** **Password rules and attempt limits** before wide launch (SEC-7).
- **OPEN-6** **Run cycles against rewards.** One 200-step reward uses one run cycle (RUN-2), and a membership adds 30
  cycles (RUN-3). As configured, those 30 cycles pay for 30 rewards, which is 6,000 steps in total, not per day. The app
  shows a 6,000-step daily goal. Confirm which is intended; if the goal is per day, the cycles or the step ratio must
  change (see also `alli-app/README.md`, "The economics").
- **OPEN-7** **Premium-yield exposure** when Garden ships: treasury-funded emission needs a modelled liability first
  (`alli-app/docs/architecture.md` section 4).

---

## 12. Acceptance and verification

| Check | How | Expected |
|---|---|---|
| Server tests | `npm test` (needs MariaDB with a user that can create `allirun_test`) | All pass; they include the ledger-equals-balance invariant, idempotent purchases, deposits, sweeps, withdrawals, sponsor changes and onboarding |
| CI | GitHub Actions on every pull request | Green on the current head |
| No wallet at sign-up | Sign in as a new member on `/` and `/classic` | No wallet screen, no recovery phrase; Wallet tab "Your wallet" shows the deposit address |
| Deposit | Send a small USDT and ALLI amount to a member's deposit address | Credited once, after confirmations, with notices |
| Membership and commission | Buy a membership under a sponsor | Debit, membership, run cycles and each commission appear together |
| Withdrawal | Request, approve, let the worker pay | Funds arrive; the amount minus fee; BscScan link e-mailed |
| Sweep | Wait for the worker | Deposit address emptied into the hot wallet; balances unchanged |
| Domain isolation | `curl` `/admin/` on a member host and on `ADMIN_HOST` | 404 and 200 |
| Before real money | Testnet dry run, then a small real deposit (for example 26 USDT) through sign-up, deposit, membership and commission | As above |

---

## 13. Glossary

| Term | Meaning |
|---|---|
| ALLI / ALLICOIN | The BEP-20 token the platform pays rewards in |
| BEP-20, BNB Smart Chain | The chain and token standard used |
| Deposit address | A member's own address derived from the xpub; the platform holds its key |
| Hot wallet | The platform's wallet that pays withdrawals and gas; key on the server, read only by the treasury worker |
| Treasury | The client's own wallet; watch-only here |
| Sweep | Moving a deposit address's tokens into the hot wallet |
| xpub | Extended public key: derives addresses, cannot spend |
| Run cycle | A unit spent by a step reward; comes from a membership or is bought or given |
| Star | The reward unit earned by running; swappable for ALLI |
| Shoe tier | Leather, Silver or Gold: sets stars per reward and cycles per renewal |
| Generation | A level in the referral tree; level 1 is the direct sponsor |
| Self-custody wallet | A wallet whose keys only its owner holds. The platform does not provide one (DEC-1) |
| Recovery phrase | The 12 words from which a self-custody wallet and its private key can be rebuilt |

---

## 14. Related documents and change log

- [`README.md`](../README.md): operation, deployment, every endpoint and setting in full.
- [`docs/handoff/live-site.md`](handoff/live-site.md): current state and traps for the next builder.
- [`docs/garden-design.md`](garden-design.md): Garden v2, the server side.
- alli-app: `README.md`, `docs/architecture.md`, `docs/referral-programs.md`, `docs/garden-staking-design.md`,
  `docs/project-spec.md`.

| Date | Change |
|---|---|
| 24 Nov 2026 | v1.0. First written specification. Records DEC-1 (no sign-up wallet) and the 2026-11-24 incident |

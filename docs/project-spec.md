# ALLI APP platform: project specification

| | |
|---|---|
| Repository | NekoBite/ALLIAPP-Current (this repo): the production back end, back office and member-site host |
| Companion | [NekoBite/alli-app `docs/project-spec.md`](https://github.com/NekoBite/alli-app/blob/main/docs/project-spec.md): the client app and its web build |
| Version | 1.2, updated 2 December 2026 against `main` at the merge of PR #95. History in section 14; how to change this document in section 15 |
| Status | The platform is live on alliapp.io. The **Garden** (ALLI staking in five pools) is built end to end (server, back office, app and web) and ships **switched off** until staff turn it on (section 4.12; switch-on order in `docs/HANDOVER.md`). Market, NFT shoes, the on-chain token wallet and the card are **not built** (section 10) |

This document says **what the platform must do and why**, in numbered requirements that can be tested.
[`README.md`](../README.md) says how each part works and how to run, deploy and operate it, and goes into detail this
spec only summarises. [`docs/handoff/live-site.md`](handoff/live-site.md) is the working note for whoever builds next,
and [`docs/HANDOVER.md`](HANDOVER.md) is the owner's guide to running the system day to day.
**The client changes requirements often: section 15 says how this document is kept in step, and `npm run docs:check`
catches the drift that can be checked by a machine.** When code and this spec disagree, one of them is wrong: fix it
and add a line to the change log (section 14).

Requirement IDs (`AUTH-1`, `WAL-3`, and so on) are stable. Refer to them in commits, tests and incident reports.

---

## 1. Purpose and scope

ALLI APP is a membership and referral platform built around a walking game. Members:

1. sign up with an email (or Google), optionally under a sponsor's invite link;
2. hold a **custodial USDT balance** on BNB Smart Chain, funded by deposits to a personal deposit address;
3. buy a **membership** (default 25 USDT for 30 days) that unlocks run cycles and team commission;
4. walk or run in the app, earning **stars** (one reward per 200 steps) that swap for **ALLI** at a staff-set price;
5. hold **ALLI** inside the platform (from stars or deposited), withdraw USDT or ALLI to a wallet they control
   elsewhere, or send either instantly to another member;
6. earn **instant, multi-generation commission** in USDT when people in their team buy a membership;
7. **stake ALLI in the Garden**: trees in five pools that share a staff-set part of every sale and pay it straight into the
   member's USDT balance (section 4.12).

Staff run all of it from a back office on a separate domain. The platform's name in everything a member reads is
**ALLI APP**; "ALLI RUN" names only the walking feature, and technical names (PM2 processes, database, environment
variables, domains, API paths) keep their old ones (DEC-8).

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
| **Staker** | A member who holds trees in a Garden pool | Staked by themselves (ALLI or USDT) or given trees by staff; paid at every sale (GAR-2) |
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
| Database | MariaDB through mysql2; migrations `001` to `034` | `migrations/`, `src/migrate.js` |
| Deposit watcher | Node process: `eth_getLogs` plus live WebSocket, and the deposit check that backs them up | `src/workers/deposits.js`, `src/services/deposits.js`, `liveDeposits.js`, `reconcile.js` |
| Treasury worker | Node process with the keys | `src/workers/payouts.js`, `src/services/payouts.js`, `sweeps.js`, `hotwallet.js` |
| Member site | The alli-app Expo web build, committed as `web/app` (and `web/demo`) | `web/`, built by `scripts/build-web.sh` |
| Previous member site | One HTML page at `/classic` | `public/classic.html` |
| Back office | One HTML file, no build step | `public/admin/index.html` |
| Process manager | PM2: `allirun-web`, `allirun-deposits`, `allirun-payouts` | README, "Server commands" and "Deploying" |
| Hosting | CyberPanel / LiteSpeed proxying to `127.0.0.1:3000` | README, "Deploying" |

**Domains.** `alliapp.io` is the member site (`PUBLIC_URL`). `allirun.allicoin.io` still works. `admin.allicoin.io`
(`ADMIN_HOST`) serves only the back office and `/api/auth` and `/api/admin`; the member domains return 404 for `/admin/`.

**Run exactly one web process**: the e-mail outbox and some rate limits assume it.

**Where the people work.** The owner deploys and operates over SSH (README, "Server commands (SSH cheat sheet)"). Work
is tracked as GitHub issues in both repositories (`docs/GITHUB-ISSUES.md`).

---

## 4. Functional requirements

### 4.1 Sign-in and accounts

- **AUTH-1** One email field decides the path. A member with a password goes to the password screen; everyone else
  receives a 6-digit code by e-mail (`/api/auth/start`, `/request-code`, `/verify`).
- **AUTH-2** After a code sign-in the member may choose a password or skip; it is offered again at the next code sign-in.
  "Forgot password" e-mails a code and then asks for a new password. Every password is subject to AUTH-7.
- **AUTH-3** Google sign-in uses the authorisation-code flow with PKCE and accepts only an e-mail Google has verified. A
  new e-mail creates an account (invite rules apply); an existing e-mail signs in to the same account.
  Google refuses this inside other apps' browsers; the app leads people out of LINE, Facebook, Messenger, Instagram and X
  (alli-app `ONB-7`).
- **AUTH-4** Sessions are an httpOnly `sid` cookie on the web. The native app sends `X-Alli-Client: app` at sign-in,
  receives a bearer token in the body, and sends `Authorization: Bearer` afterwards. The token never appears in a body
  for web clients. Native Google sign-in returns through `alli://auth?c=<one-time code>` and a PKCE exchange
  (`POST /api/auth/app/exchange`); codes live two minutes and work once.
- **AUTH-5** Staff cannot use Google. A staff password may only be set or changed with an e-mailed code from the last
  15 minutes. Every staff sign-in is written to the audit log (`staff.signin`).
- **AUTH-6** Suspending a member or changing a password ends their sessions, cookie or bearer alike.
- **AUTH-7** A password must have 8 to 128 characters, at least one letter and one number, must not be one of the
  common breached passwords (`src/lib/password.js`) or one repeated character, and must not contain the member's own
  e-mail name (at least 3 characters of it). It is checked wherever one is set (sign-up, change, reset, staff) by
  `passwordProblem()`, and the app applies the same rules as the member types. The refusal says what to change.
- **AUTH-8** Five wrong passwords in a row lock **password** sign-in on that account for 15 minutes; a correct password
  clears the count. The e-mailed code still works, so a lock is never the same as losing the account. `/api/auth/login`
  answers `reason: 'locked'` with the minutes left so the app can say so.
- **AUTH-9** Staff with `members.manage` can **Unlock password** (clear the count and the lock, change nothing else)
  or **Reset password** (a reason is required; remove the password, end every session; the member signs in with an
  e-mailed code and chooses a new one). Staff never see or set a member's password. Both are audited.
- **ACCT-1** A username is chosen once after sign-up, is unique ignoring case, and is the member's invite link
  `/r/<username>`.
- **ACCT-2** A new member's sponsor is set at sign-up from the invite link. With no valid invite they are placed under
  the **default sponsor** (a setting). With invite-only sign-up on, a valid invite is required.
- **ACCT-3** Every sponsor change is recorded (`sponsor_changes`: `default`, `legacy` or `manual`; `users.sponsor_source`
  also has `invite`). A sponsor set by hand (`manual`) is never replaced automatically. A change that would create a
  loop, name the same person, or leave the member where they are is refused.
- **ACCT-6** Staff move **one** member to another sponsor: in the back office (member page, **Change sponsor**, or
  **Change user in generations** to pick someone from the member's team) or on the server with `npm run set-sponsor`.
  Both go through `changeSponsor()`. The member's whole team moves with them; commission already paid stays where it was
  paid; later purchases pay the new upline. A preview shows who earns before and after (viewing it needs `members.view`;
  applying needs `members.manage` and a reason). The change is audited (`members.sponsor_changed`).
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
- **DEP-6** **The deposit check.** The watcher only reads blocks newer than the last one it scanned, so a deposit it
  skips stays skipped. Every `RECONCILE_POLL_MS` (10 minutes) it therefore compares every deposit address's USDT and
  ALLI on the chain with what was credited and not swept; where the chain holds more, it reads that one address's
  Transfer history from the member's sign-up and credits what is missing through the DEP-1 path, so nothing is credited
  twice. What it still cannot explain is shown on the Dashboard and e-mailed once to every superadmin, and nothing is
  swept (SWP-5). `npm run reconcile-deposits` runs it by hand (a preview; `--confirm` credits).

### 4.3 Membership, purchases and commission

- **MEM-1** A membership is bought from the USDT balance in **one database transaction**: debit the price, extend the
  membership (time stacks), add run cycles (`shoeTiers[tier].runsPerRenewal`), and credit every eligible sponsor. All of
  it happens or none of it does. A balance never goes negative, including under double-clicks and concurrent requests.
- **MEM-2** Extra run cycles can be bought on top of an active membership at `extraRunPrice` each (default 0.8333333
  USDT), at most `extraRunMaxPerMonth` per calendar month (30 on any install: migration 012 lowered it from 300). They pay commission on **percent** levels only.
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
- **ALLI-2** With `freeTierWithdrawals` off, a member with no active membership (never bought one, or let it run out)
  may withdraw only ALLI they deposited themselves; ALLI from stars stays until they have an active membership.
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
  reviewed). ALLI withdrawals are auto-approved only while `alliAutoWithdraw` is on (default off), at any amount that
  passes WDR-3. Staff approve up to 200 at once or reject with a reason the
  member sees.
- **WDR-5** The payout worker pays one withdrawal at a time. It **saves the signed transaction before broadcasting** and
  re-broadcasts that exact transaction after a crash, so no one is paid twice. It waits `PAYOUT_CONFIRMATIONS`, marks
  the withdrawal sent and e-mails a BscScan link. A reverted or un-minable transaction is refunded after a last receipt
  check. If the hot wallet is short of USDT or BNB the worker stops and reports it (`GET /api/admin/payout`).
- **WDR-6** With `freeTierWithdrawals` off, a member with no active membership (never bought one, or let it run out)
  may withdraw only USDT they deposited themselves, less what they withdrew and spent.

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
- **SWP-5** A sweep moves only what was **credited** (the member's unswept deposits, never more than the address
  holds), never the address's whole balance. Tokens at an address that were never credited stay there for the deposit
  check (DEP-6) to find, instead of being carried into the hot wallet unseen.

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
- **LEG-7** With `legacyStepAtSignup` off, the LEG-2 question is not shown at sign-up. Each new member is sent a notice
  (bell and e-mail) that opens it ("We found your AURA RUN account" when their e-mail matches an old account still
  waiting). Staff with `members.legacy` can send the same notice once to every existing member who never answered it
  (Settings); a member already sent it is skipped, and the send is audited.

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
  `notifications.send`, `members.reports`, `audit.view`, `garden.view`, `garden.plant`, `garden.approve`, `garden.whitelist`, `garden.buyback` (Garden trees and pools; staff give seeds in any pool and a second staff member approves; staff manage each pool's whitelist; buying trees back). SUPERADMIN has all of them plus staff management, treasury and balance
  adjustment. A superadmin cannot demote or suspend themselves, and the last superadmin cannot be removed.
- **ADM-3** Staff can adjust a member's USDT balance (superadmin only, reason required, through the ledger), run cycles
  (a number to add or remove, reason required, bounded by `maxRunCycleAdjustment`, optimistic `expected` check; in bulk
  up to 10,000 members, all or nothing, idempotent) and stars (STAR-1).
- **ADM-4** Every staff action is written to the audit log, which can be exported as CSV (`audit.view`).
- **ADM-5** Settings are versioned. Each change records who, when, what and an optional note, and keeps the history.
  Maintenance mode, invite-only sign-up and member suspension are available.
- **ADM-6** The dashboard reports revenue as memberships + extra runs + withdrawal fees, by source, plus ALLI held,
  deposited, withdrawn, swept and swapped. ALLI withdrawal fees are reported in ALLI, not in USDT revenue.
- **ADM-7** `members.manage` covers suspending and restoring an account, unlocking or resetting a password (AUTH-9) and
  applying a sponsor change (ACCT-6). A superadmin can also place every member who has no sponsor under the default
  sponsor in one step.
- **ADM-8** The back-office menu is grouped by area (2 Dec 2026): **RUN** (RUN report, Quests & Rewards, Commission
  Config), **Garden** (Garden report, Garden trees, Whitelist, Buy-back, Garden settings), **Members** (Members, Commissions, Old
  accounts, Announcements, Issue reports), **Finance** (Finance report, System Wallet & Gas, Withdrawals) and **System** (Settings,
  Staff & Roles, Admin Logs, Error Logs), under the overview Dashboard. A button beside the logo hides and shows the menu;
  the choice is remembered in that browser. Each report is one page for executives
  (`src/services/reports.js`, `GET /api/admin/reports/run | garden | finance`):
  - RUN: members, active memberships, revenue and net after commission (today, 7 and 30 days), memberships, extra runs,
    runs, steps and stars, 30 days day by day, members by shoe tier, top runners.
  - Garden: each pool's fill, stakers, ALLI staked, whitelist size, paid and kept; ALLI unlocked now, in 30 days and later;
    buyback and team; fruit not picked up and collect-all fees; largest stakers.
  - Finance: USDT and ALLI owed to members (balances, withdrawals on their way, and the Garden stakes that can be
    taken out, in the currency they return) against what the system holds (hot wallet, treasury, unswept deposits), with the surplus or the
    shortfall: what has to be kept for every withdrawal to be paid. Also what the hot wallet needs for the approved
    queue, gas, and 30 days of money in and out.
- **ADM-10** Error Logs (System, `audit.view`) shows what failed in the web server (every 500, sign-in with Google,
  email, background jobs, crashes), the deposit watcher, the treasury worker (`src/services/errorLog.js`,
  `GET /api/admin/errors`) and members' apps. One row per distinct problem with a count and first and last time; staff
  mark it resolved (audited), and it opens again if it recurs. Configured secrets, URL paths and logins, and full email
  addresses are removed before saving. Rows are kept 90 days: 2,000 at most, and 500 from apps. The app (alli-app
  `ERR-1`) reports to `POST /api/client-errors`, public and limited: 16 KB a report, 20 per address in 10 minutes, 60 a
  minute in total; wallet keys are removed.
  The live deposit feed reconnecting is not an entry unless it stays down for 2 minutes. When `TECH_OPERATOR_EMAILS` is
  set, only those staff see Error Logs (the page, its badge and the entries on a problem report); other superadmins do
  not. Dashboard warnings are not affected.
- **ADM-11** Members report a problem from the screen they are on (alli-app `ERR-2`, `POST /api/me/issues`): 5 to 2,000
  characters, an optional PNG, JPEG or WebP screenshot up to 2 MB, five reports an hour. The screen, platform, app
  version, device and what had just failed in their app come with it. Staff with `members.reports` read them under
  Members, Issue reports (`src/services/issues.js`), set new / investigating / resolved, and reply; a reply reaches the
  member as a notification and an email. Status changes and replies are audited. With `audit.view` a report also shows
  that member's Error Logs entries from the day before. A member cannot answer a reply; they send a new report.
- **ADM-12** **Sorting is the same on every paged list** (24 Dec 2026): Members, Garden trees, Commissions, Withdrawals,
  Admin Logs, Error Logs, Issue reports, and Old accounts' requests and archive. Dropdowns above the table
  choose one order, by text (A to Z), number (highest or lowest) or date (newest or oldest), or click a column title.
  Garden trees also has a dropdown to show one tree. The server sorts the whole list (`src/lib/sort.js`: allowed columns only,
  empty values last); amounts in ALLI and USDT are grouped by currency first. The page's part is `sorter` in the admin page.
- **ADM-9** Members shows each member's shoe tier (worked out in SQL with the rule in `src/services/shoes.js`), their ALLI
  in the app and staked in the Garden, and a summary by tier (members, active memberships, ALLI in the app, staked and in
  total, USDT). The list filters by tier and sorts by any column (ADM-12;
  `GET /api/admin/members?tier=&sort=`, `GET /api/admin/members/tiers`).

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
- **SITE-5** The front page wears a seasonal theme (Christmas, New Year, Lunar New Year, Valentine's Day, Easter,
  Mother's Day, Father's Day, Halloween, Thanksgiving, and Spring, Summer, Autumn and Winter on the other days): words, an
  animated picture and an accessory on the logo, never a promise of a reward. The same theme dresses the sign-in page, the
  step counter on Today, the Run tab, the live run and the Garden's trees. Staff choose Automatic (the calendar in `src/services/season.js`, the same as alli-app's
  `src/features/landing/season.ts`), Off, or one theme until an end date, and for each theme switch it on or off,
  pick the From and To date of its next two occurrences and write its greeting, headline, rotating line and message
  (`siteSeason`, `siteSeasonUntil`, `siteSeasonsOff`, `siteSeasonDates`, `siteSeasonMessages`). `/api/public/info` carries the choice; `/api/public/season` gives it to any site.
  Reduced motion shows the decoration still.
- **SITE-6** A signed-in member with no running membership sees a popup on the app's home screen: **join** (never had one:
  benefits and price) or **expired** (the end date, what stops without it, the run cycles they keep). Its button opens
  the Buy tab of the USDT balance. It shows once per launch, and "Don't show this again today" hides it until the next
  day. Everything in it comes from `GET /api/me`, so it follows the settings (alli-app `ACC-6`).

### 4.11 Transfers between members

Design note: [`docs/design/2026-11-25-internal-transfers.md`](design/2026-11-25-internal-transfers.md).

- **TRF-1** A member may send USDT from their balance, or ALLI held in the app, to another member by `@username` or by
  the other member's deposit address. It is **instant and final**: one database transaction debits the sender and
  credits the recipient, with no chain transaction, no fee, no staff review and no reversal. A wrong recipient can only
  be put right by staff with an audited adjustment.
- **TRF-2** Transfers are **off** until staff turn on `transfersEnabled`. Each currency has a minimum and a 24-hour
  limit (`minTransferUsdt`, `dailyTransferUsdt`, `minTransferAlli`, `dailyTransferAlli`).
- **TRF-3** Refused: the member themselves, a member that does not exist, a suspended recipient, an amount under the
  minimum or over the limit, and an amount over the sender's balance (which changes nothing). `POST /api/me/transfers`
  requires an `Idempotency-Key`; a repeat returns the first answer and moves nothing.
- **TRF-4** The **free-tier rule** of withdrawals applies (WDR-6, ALLI-2): until a member has bought a membership they
  may send only money they deposited themselves, less what they already withdrew or sent. Without it, free credit
  farmed on many accounts could be gathered into one paying account.
- **TRF-5** Both sides get a notice (the recipient also by e-mail), and both histories show `transfer_in` or
  `transfer_out`. Only the other member's **username** is shown to a member, never their e-mail.
- **TRF-6** Typing another member's deposit address in the Withdraw screen looks it up first
  (`GET /api/me/transfers/lookup?address=`, 20 a minute, answers only `{ member, self, suspended, username }`) and offers
  this transfer instead of refusing it. An on-chain withdrawal to a member's own deposit address is still refused
  (WDR-3). A paused withdrawal switch does not block a transfer.

### 4.12 Garden (ALLI staking in five pools)

Design and reasoning: [`garden-design.md`](garden-design.md) (section 0 is what is built) and alli-app
`docs/garden-staking-design.md`. The Garden ships **off** (`gardenEnabled`, GAR-14).

- **GAR-1** There are **five pools**, each shown as a tree: **pool 1 OTC stakers** (Apple), **pool 2 ALLI RUN members**
  (Orange), **investors** (Mango), **owner** (Diamond) and the **USDT tree** (Cherry). A **tree** is one seed of the
  pool: **1,000,000 ALLI** (the USDT tree: 100 USDT). **Each pool sells its seeds for ALLI or USDT** (`seedCurrency`,
  GAR-18), ALLI but for the USDT tree at the start. A pool holds `capSeeds` trees (1,000, so 1,000,000,000 ALLI). All of
  it is the `gardenPools` setting, per pool.
- **GAR-2** **Every sale pays the pools by percentage of its price** (a membership or extra runs). Each pool gets
  `pctOfSale` % (at the start 4, 4, 4, 12 and 0 of a 25 USDT sale: 1, 1, 1, 3 and 0 USDT), never more than the sale has left
  after the commission it paid. A tree gets the pool's amount ÷ `capSeeds`, so a staker with N trees gets N ÷ `capSeeds`
  of the pool (10,000,000 ALLI of a 1,000,000,000 pool is 1 %). **Stakers are credited straight into their USDT balance in
  the sale's own transaction** (a `garden_reward` ledger row each, pointing at the pool's inflow); a failed sale pays
  nothing; **the part nobody has staked stays with the platform** (`garden_pools.kept_total`).
- **GAR-3** **Buyback** (`gardenBuybackPct`, 20) and **team** (`gardenTeamPct`, 6) are recorded per sale in
  `garden_allocations` and reported in the back office. Nothing is bought or sent on chain. Pools, buyback and team
  together must not exceed 100 % (the rest is the referral commission, COM-1).
- **GAR-4** **Who may stake themselves** is set per pool: `memberStaking` (otherwise only staff give trees),
  `whitelistOnly` (only members on the pool's whitelist, GAR-8) and `requireMembership` (an active ALLI RUN membership).
  When both rules are on, both apply. At the start: pool 1 whitelist only; pool 2 ALLI RUN members only; investors and owner
  given by staff; the USDT tree open to anyone once switched on. Each pool also has an on/off switch.
- **GAR-5** **Staking ALLI** (`POST /api/me/garden/stake`, `Idempotency-Key` required; pools whose seeds are sold for
  ALLI) moves whole trees' worth of ALLI
  from the member's in-app balance into a stake (`alli_entries` kind `garden_stake`). A full pool refuses; room opens when
  someone takes ALLI out. Each stake is its own planting with its own lock (`gardenLockMonths`, 3), and a member can hold
  many plantings, of one kind or several.
- **GAR-6** **Seeds sold for USDT** (`POST /api/me/garden/usdt`, `pool`, the USDT tree when left out) are paid from the
  USDT balance (`garden_plant` ledger row) and return the ALLI their USDT bought on planting day, fixed then. They pay the
  Garden referral commission (GAR-13), and need the ALLI price set. The USDT tree is off until staff switch it on and
  give it a share.
- **GAR-18** **Staff choose each pool's seed currency**, ALLI or USDT (Garden settings, beside the seed size;
  `commission.edit`). It applies to new seeds: a stake keeps what it was bought with. A purchase in the other currency,
  from a screen loaded before the change, is refused (409) and takes nothing. Who may stake (GAR-4) does not change.
  Switching the currency in the back office empties the seed size, so a size in ALLI is never saved as USDT.
- **GAR-19** **Staff choose what each pool's trees come out as** (23 Dec 2026; Garden settings, "Withdraw per seed", between
  the seed size and the pool size; `commission.edit`): a currency, ALLI or USDT (`returnCurrency`), and an amount per seed
  (`returnSize`), apart from what the seed is paid with. Example: 50 USDT in, 500,000 ALLI out. Blank gives back what was
  paid in: the same amount in the same currency, or its worth in the other at that day's `alliPriceUsdt`. The amount is
  **fixed on the stake on planting day** (`garden_stakes.return_currency` with `alli_returned_on_sale` or
  `usdt_returned_on_sale`), so later changes to the pool or the ALLI price touch new seeds only. A pool needs an ALLI price
  to be open only when it converts (blank, and the two currencies differ). A purchase carries the terms the member was
  shown (`terms`) and is refused with 409 if they have changed. The page warns when an amount gives back more than is paid
  in at today's price: the platform covers that difference. Seeds planted before this return the ALLI they were sold with.
- **GAR-20** **Buying trees back** (23 Dec 2026; the Buy-back page, `garden.buyback`; `src/services/gardenBuyback.js`). The
  community agreed to it, so members do not accept one by one, and **one staff member does both steps**. (1) **The notice**
  goes to the holders of a pool, or the chosen ones, in the app and by email, with each member's own figures (`{trees}`,
  `{refund}`), and a reason is recorded, such as where the members agreed. It moves no money. (2) **The refund** gives each of
  them what they paid for the trees they still hold, in the currency they paid (`garden_buyback`), locked or not, and ends
  those stakes; all in one transaction, once. It is refused if the figures differ from those staff confirmed, as when a
  member took trees out in between. Only trees listed in the notice are refunded, never ones bought after it. Fruit already
  paid stays with the member and referral commission with the sponsors. Trees given by staff are left out: nothing was paid
  for them here. A buy-back can be cancelled before its refund, which tells the members. Everything is audited. It is not
  `gardenBuybackPct` (GAR-3), which only records a share of sales.
- **GAR-7** **Staff give trees in any pool** (a manual stake; `garden.plant`): nothing is taken from the member, they need
  not be whitelisted, and a **second staff member approves** (`garden.approve`) before the trees count. Staff may set the
  ALLI the member takes out for an OTC deal (`alliAmount`; blank is what the pool's seeds return, GAR-19). Planting, approval and rejection
  are audited.
- **GAR-21** **Correcting trees** (24 Dec 2026; "Correct" on the Garden trees page, `garden.approve`, `correctTrees`). On
  any active stake in any pool, given by staff or paid for by the member, one staff member sets how many trees it is (0
  takes them all away) and what each returns. The page shows before, after and any refund to confirm first.
  Trees a member paid for never lose their deposit: a lower return refunds the same part of it to their balance; where
  the deposit and the return are in different currencies, only trees taken away are refunded. Staff can choose not to
  refund when the stake was split and the other half is another stake (CR-034): the member is told, the audit log records the
  amount, and this stake's paid amount falls by it so it is never paid later. Taking every tree away always refunds. While plantings need a
  second approval, a correction cannot give more (dividing a stake into more trees of today's size is allowed). It needs
  room in the pool. The lock, rewards and commission already paid stay. The member is told, and it is audited.
- **GAR-22** **Splitting older trees** is part of GAR-21 since CR-030: 1 Orange tree of 1,000,000 ALLI is corrected to 2
  trees returning 500,000 each.
- **GAR-8** **Whitelists** (`garden_whitelist`; `garden.whitelist`) list who may stake in a pool set to whitelist only.
  Taking a member off stops new stakes and leaves the trees they hold.
- **GAR-9** **Taking trees out** (`POST /api/me/garden/stakes/:id/unstake`, `Idempotency-Key`) is possible after the stake's
  lock, for any number of its trees. What comes back is what the stake returns (GAR-19), in proportion (the last trees take the
  rest, so nothing is lost to rounding), to the in-app balance of that currency: ALLI (`alli_entries`) or USDT (through the
  ledger), kind `garden_unstake`. The member's share falls with the
  trees and the room opens. It stays open when the Garden is switched off.
- **GAR-10** **Fruit.** What a sale paid a staker is already in their wallet; **picking up the fruit** only shows it
  (`POST /api/me/garden/pick-up`, no money moves), with a popup in the app, and the member is told once ("Your fruit is
  ready") when fruit appears on a tree with none waiting. The view counts fruit and never shows an amount before it is
  picked up. **The owner's pool has no fruit**: it is a dividend, reported on `GET /api/me/garden/dividends` (totals for
  today, 7 and 30 days and all time, a daily series and the latest payments).
- **GAR-11** **Collect all.** Picking up one planting is free. Picking up every planting at once, when more than one has
  fruit, costs `gardenCollectAllFeeAlli` ALLI (0 at the start) from the in-app ALLI balance (`garden_collect_fee`), and is
  refused, with a pointer to the free way, when the balance is short.
- **GAR-12** **Trees given by staff** return what the pool's seeds return on the day they are approved (GAR-19), fixed then,
  unless staff gave an ALLI amount for the deal.
- **GAR-13** **Garden referral commission** (`gardenCommission`) is paid in the planting's own transaction up the sponsor
  chain, at each sponsor's own position (no roll-up): USDT on USDT-tree seeds, and, if switched on, ALLI (percent levels
  only) on staff-given trees. Staking ALLI from the balance pays none. Run's levels never apply to it.
- **GAR-14** **`gardenEnabled`** off: no sale pays any pool and nobody can stake or buy, but members can still take ALLI
  out and pick up fruit, so switching it off never traps money.
- **GAR-15** The **morning dew** is the one daily activity at launch: the first of the day grows every seed the member owns
  into a tree. It writes to no money table.
- **GAR-16** **Integrity.** Locks are taken in one order, **pools, then members, then balances** (`lockPools`), so a sale
  crediting stakers never waits on a staker waiting on the sale. Every money-moving Garden call is idempotent. For every
  pool, paid + kept equals the money it was given, and a member's balance equals their ledger sum (tests).
- **GAR-17** **The back office reports it** (ADM-8): the Garden report, the Garden trees page (pools, every stake, trees
  waiting for approval, a dry run of a sale) and, in the Finance report, the Garden ALLI that members can take out against
  the ALLI the system holds.

---

## 5. Configurable numbers (defaults)

Edited in the back office; versioned and audited (ADM-5). Source: `src/services/settings.js`.

| Setting | Default | Meaning |
|---|---|---|
| `maintenanceMode`, `maintenanceMessage` | off, "ALLI APP is being upgraded…" | Closes the member site (the back office and sign-in stay open) |
| `referralRequired` | off | New accounts need a valid invite link |
| `defaultSponsor` | empty | Username every sign-up without an invite link is placed under (ACCT-2) |
| `membershipPrice`, `membershipDays` | 25 USDT, 30 days | Price and length of a membership |
| `runCyclesPerMembership` | 30 | Used with the shoe tier's `runsPerRenewal` |
| `commissionLevels` | none until set | Per generation: `percent` or `fixed` |
| `requireActiveMembership` | on | Sponsors must be active to earn (COM-3) |
| `rollupCommission` | off | Active uplines take the place of lapsed sponsors (COM-7) |
| `extraRunPrice`, `extraRunMaxPerMonth`, `extraRunCommission` | 0.8333333, 30, on | Extra run cycles (migrations 004 and 012 set these; the code's own fallback is 0 and 300) |
| `signupRunCycles` | 1 | Free run cycles at sign-up |
| `shoeTiers` | see RUN-3 | Steps and stars per reward, daily star limit, cycles per renewal, active |
| `goldDirectReferrals` | 5 | Direct referrals needed for Gold |
| `maxStepsPerMinute` | 0 | 0 = no limit |
| `starValue`, `alliPriceUsdt`, `swapEnabled`, `swapMinStars` | 1, 0, off, 1 | Star to ALLI swap (closed until priced) |
| `gardenEnabled` | off | The Garden pays stakers and takes new stakes. Off: no sale pays the pools, but members can still take ALLI out and pick up fruit |
| `gardenPools` | pool 1 OTC stakers 4 % (whitelist only), pool 2 ALLI RUN members 4 % (active membership), investors 4 % and owner 12 % (given by staff), USDT tree 0 %; all closed; seeds of 1,000,000 ALLI (USDT tree: 100 USDT); 1,000 seeds per pool | The five staking pools: each one's switch, % of every sale it gets, seed size and what it is in (`seedCurrency`, `ALLI` or `USDT`), what a seed comes out as (`returnSize`, blank = what was paid in, and `returnCurrency`, `ALLI`), pool size in seeds, and who may stake themselves (`memberStaking`, `whitelistOnly`, `requireMembership`). A staker's share is their seeds ÷ the pool size; the unstaked part stays with the platform. Needs `commission.edit` |
| `gardenCollectAllFeeAlli` | 0 | ALLI charged when a member collects the fruit of more than one tree in one tap; one tree at a time is free. Needs `commission.edit` |
| `gardenBuybackPct` | 20 | % of every sale recorded as buyback (reported in the back office). Needs `commission.edit` |
| `gardenTeamPct` | 6 | % of every sale recorded for the team (app development and marketing). Needs `commission.edit` |
| `gardenLockMonths` | 3 | How long new stakes are locked before ALLI can be taken out |
| `gardenRewardDecimals` | 6 | Decimals the app shows for a Garden reward below 0.1 USDT (1–18); a smaller one reads "< 0.000001". Display only |
| `gardenReferralVisible` | on | Shows the Garden referral program in the app ("Invite gardeners" banner, Garden in the referral pages). Off hides it everywhere; staking is unaffected. Needs `settings.edit` |
| `gardenOwnerView` | report | How the app shows the owner's pool: `report` (dividend dashboard only) or `tree` (the Diamond tree: plant it, collect diamonds, for demos). Money is paid the same either way. Needs `settings.edit` |
| `gardenPlantApproval` | on | A second staff member approves staff plantings (investors' and owner's pools) |
| `gardenCommission` | no levels | Garden referral commission on USDT-tree seeds (USDT) and, if set, staff plantings (ALLI, percent levels only): levels, who qualifies. Needs `commission.edit` |
| `withdrawalsEnabled`, `minWithdrawal`, `withdrawalFee`, `dailyWithdrawalLimit`, `autoApproveBelow` | off, 10, 0, 1000, 0 | USDT withdrawals |
| `alliWithdrawalsEnabled`, `minAlliWithdrawal`, `alliWithdrawalFee`, `dailyAlliWithdrawalLimit` | off, 1000, 0, 0 (no limit) | ALLI withdrawals, in ALLI |
| `alliAutoWithdraw` | off | On: ALLI withdrawals skip staff review (WDR-4) |
| `transfersEnabled`, `minTransferUsdt`, `dailyTransferUsdt`, `minTransferAlli`, `dailyTransferAlli` | off, 1, 500, 100, 5000 | Transfers between members (TRF-2) |
| `freeTierWithdrawals` | on | Whether non-members may withdraw credit they did not deposit |
| `hotWalletAlertBnb` | 0.02 | Low-gas alert |
| `legacyAutoClaim`, `legacyAutoClaimUnverified`, `legacyFreeMembershipDays` | on, on, 30 | Old-account move |
| `legacyStepAtSignup` | on | Whether new members are asked "Were you an AURA RUN member?" right after sign-up; off: they are sent a notice that opens it (LEG-7) |
| `oldTeamVisible` | on | Whether the app may show a member their old AURA RUN team (hidden until the member ticks "Show my old AURA RUN team"); off: never sent |
| `webTestRun` | on | Free test run button on `/classic` |
| `siteSeason` | `auto` | The front page's seasonal theme: `auto` follows the calendar in `src/services/season.js`, `off` shows none, a theme's id (`newyear`, `christmas`, `valentines`, `lunarnewyear`, `easter`, `mothersday`, `fathersday`, `halloween`, `thanksgiving`, `summer`, `fall`, `spring`, `winter`) shows it now. Back office › Seasonal themes |
| `siteSeasonUntil` | empty | Last day (UTC) a chosen theme stays on before going back to `auto`; empty = until changed. Cleared for `auto` and `off` |
| `siteSeasonsOff` | none | Themes the calendar skips in `auto` |
| `siteSeasonDates` | none | From and To dates staff picked for one occurrence of a theme (`{ theme: { year: { from, to } } }`); other years keep the calendar's |
| `siteSeasonMessages` | none | Staff's own words for a theme (`greeting` and `headline` up to 40 characters, `line` 60, `message` 140); a missing one keeps the preset |
| `maxRunCycleAdjustment`, `maxStarAdjustment` | 300, 100 | Largest single staff adjustment |

Environment (`.env`, `.env.payout`): see `.env.example` and the README for `DB_*`, `PUBLIC_URL`, `ADMIN_HOST`,
`APP_SECRET`, `DEPOSIT_XPUB`, `BSC_RPC_URL`, `BSC_WS_URL`, `CHAIN_ID`, `USDT_ADDRESS`, `ALLI_ADDRESS`,
`DEPOSIT_CONFIRMATIONS`, `PAYOUT_CONFIRMATIONS`, `PAYOUT_MIN_BNB`, the `SWEEP_*` limits, the `RECONCILE_*` deposit-check
settings (DEP-6), `EMAIL_BATCH` and `EMAIL_POLL_MS`, `TREASURY_CHANGE_DELAY_HOURS`, `TREASURY_ALERT_EMAILS`, `SMTP_URL`,
`MAIL_FROM`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and (treasury worker only) `PAYOUT_PRIVATE_KEY` and
`DEPOSIT_MNEMONIC`. A change to `.env` needs `pm2 restart <process> --update-env`.

---

## 6. Data model

Migrations are additive and numbered. The ledgers are append-only: a balance is always the sum of its entries.

| Domain | Tables (migration) |
|---|---|
| Accounts, sessions | `users` (roles and permissions are columns of it), `login_codes`, `sessions`, `app_sign_in_codes` (001, 006, 007, 019) |
| USDT ledger, purchases, commission | `ledger_entries`, `balances`, `purchases`, `commissions` (001, 004) |
| Deposits | `deposits` (001), `alli_deposits` (021), `worker_state` (001; `value` is TEXT since 026) |
| Withdrawals | `withdrawals` (002, 018) |
| Settings and audit | `config_versions` (versioned settings), `audit_log` (003) |
| Error log | `error_logs` (031) |
| Members' problem reports | `issue_reports`, `issue_replies` (032) |
| Run cycles | `run_cycle_entries` (008), `run_cycle_batches` (011) |
| Stars, ALLI | `star_entries`, `alli_entries` (009, 021) |
| Runs | `runs` (010, 012, 013), `users.step_carry` |
| Old accounts | `legacy_imports`, `legacy_members`, `legacy_commissions`, `legacy_requests`, `legacy_request_messages` (014, 020) |
| Sponsors | `sponsor_changes` (014; `manual` since 023), `users.sponsor_source` |
| Commission roll-up | `commissions.rolled_from_id` (024) |
| Transfers between members | `transfers` (025) |
| Garden | `garden_pools`, `garden_stakes`, `garden_inflows`, `garden_picks` (`fee_alli` since 030), `garden_commissions`, `garden_activity_plays` (027, reshaped for five pools in 028); `garden_unstakes`, `garden_allocations` (028); `garden_whitelist` (029); `garden_buybacks`, `garden_buyback_stakes` (034); `alli_entries` kinds `garden_stake`, `garden_unstake`, `garden_collect_fee`, `garden_sellback`, `garden_commission` and `ledger_entries` kinds `garden_reward`, `garden_plant`, `garden_commission`, `garden_unstake` (033); `garden_buyback` in both (034) |
| Sweeps, treasury | `sweeps` (015, 022), `hot_wallet_transfers`, `treasury_challenges`, `treasury_changes` (016) |
| Notifications | `notifications`, `broadcasts`, `email_outbox` (017) |

Garden v2 migrations start at **035** (027 to 030 are the Garden, 031 the error log, 032 problem reports , 033 what seeds come out as and 034 buy-backs; all are already in).

---

## 7. External interfaces

| Interface | Notes |
|---|---|
| Member API `/api/auth/*`, `/api/me/*`, `/api/public/info` | Cookie or bearer session; `Idempotency-Key` on money-moving calls; per-member rate limits |
| Admin API `/api/admin/*` | Cookie session on `ADMIN_HOST` only; table of endpoints in the README, "Admin". Garden: `/garden/trees`, `/garden/pools`, `/garden/dry-run`, `/garden/plant` (+ `/:id/approve`, `/:id/reject`), `/garden/whitelist`; reports: `/reports/run`, `/reports/garden`, `/reports/finance`, `/members/tiers` |
| Garden member API `/api/me/garden/*` | `GET /` (the portfolio), `GET /picks`, `GET /dividends`, `POST /stake`, `POST /usdt`, `POST /stakes/:id/unstake`, `POST /pick-up`, `POST /activities/morning-dew`; `Idempotency-Key` on stake, usdt and unstake (GAR-5, GAR-6, GAR-9) |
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
- **SEC-7** Passwords follow AUTH-7 and are locked after five wrong guesses (AUTH-8), for members and staff alike. This
  closes the accepted risk of the first release (no rules, no limit); see OPEN-5, resolved 27 Nov 2026. A staff
  password remains a way into the back office, so staff should use long ones.

**Integrity and reliability**
- **REL-1** The ledger is the record of what each member is owed. Back it up daily; `scripts/deploy.sh` also dumps the
  database before every deploy.
- **REL-2** Deploys use `scripts/deploy.sh` only (dry run first). It fast-forwards `main`, backs up, installs, migrates,
  restarts the web process, verifies it answers with live settings, and rolls the code back on failure. The database
  is not rolled back, so migrations must stay additive.
- **REL-3** Workers survive crashes without double payment (WDR-5, SWP-4).
- **REL-4** A deploy leaves no worker on older code: it restarts the deposit watcher and the treasury worker whenever
  either runs code older than the files on disk (anything under `src/`, or the dependencies), checks each one comes back
  and stays up, waits for the deposit watcher's report and says which tokens it watches, and warns loudly about a worker
  missing from PM2. `--workers` forces a restart; `--no-workers` skips it. (A watcher left on older code once missed
  every ALLI deposit.)
- **REL-5** A deposit the watcher skipped is found and credited by the deposit check (DEP-6), not by luck or by a
  member complaining.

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
| DEC-4 | **Commission is instant and in USDT.** By default a lapsed sponsor's share is not passed up; the owner may switch on `rollupCommission` so the next active upline takes their place (COM-7). | Matches the live AURA RUN rules; the roll-up was added at the owner's request. | Nov 2026; roll-up 24 Nov |
| DEC-5 | **Steps, not GPS, judge a run.** No step limit per minute (0). | The client prefers an easy game; people on treadmills must not be penalised. | Nov 2026 |
| DEC-6 | **Old AURA RUN balances and wallets do not move.** Team and shoe tier do. | The old vendor held those keys and is gone. | Nov 2026 |
| DEC-7 | **The web build is the member site until the store apps ship.** | The store release waits for the DUNS number. | Nov 2026 |
| DEC-8 | **The platform is called ALLI APP.** "ALLI RUN" names only the walking feature. PM2 processes, the database, environment variables, domains and API paths keep their old names. | Owner's rename; renaming technical names would break a running system for no benefit. | 25 Nov 2026 |
| DEC-9 | **Transfers between members are instant, free and final, and ship switched off.** | A book move needs no chain round trip; an on-chain withdrawal to a member's deposit address would cost gas twice and be re-credited as a deposit. Default-off is the guard until legal sign-off (OPEN-8). | 25 Nov 2026 |
| DEC-10 | **A sponsor set by hand is final** until someone sets it by hand again. | The default sponsor's placement and old-account moves must not undo a correction made on purpose. | 24 Nov 2026 |
| DEC-11 | **Passwords have rules and a lock; the e-mailed code is the way back in.** | "1" was accepted as a password and a wrong guess cost nothing. A lock is never the same as losing the account. | 27 Nov 2026 |
| DEC-12 | **Deposits are verified against the chain, not only read from it.** The deposit check compares balances with credits, and sweeps move only credited funds. | A watcher that only reads new blocks cannot see what it skipped. | 29 Nov 2026 |
| DEC-13 | **The Garden is ALLI staking, not a game of care.** Trees are stakes; what they pay depends on sales, not on tapping. Play (the morning dew, later activities) never changes a balance. | The client's staking programme; investors must not lose rewards for not tapping, and the product must not depend on effort. | 19 Nov 2026 |
| DEC-14 | **Every sale is split by percentage of its price among five pools, buyback, team and commission, and stakers are paid straight into their wallet at that moment.** The unstaked part of a pool stays with the platform. | The client's sheet ("ALLI Garden Staking Model"): 4 / 4 / 4 / 12 % to the pools, 20 % buyback, 6 % team, up to 50 % commission. Paying at the sale replaced the earlier hidden-fruit design, where the money reached the wallet only when picked. | 2 Dec 2026 |
| DEC-15 | **A tree is 1,000,000 ALLI** (the USDT tree 100 USDT), fixed per planting; a pool is 1,000 trees. Prices and sizes are staff settings and change only new trees. | The owner's price (30 Nov, ALLI tree "1,000,000 ALLI per seed", USDT tree "100 USDT per seed"), confirmed 2 Dec. | 30 Nov 2026 |
| DEC-16 | **Pool 1 is for the client's OTC stakers (whitelist); pool 2 is public but only for ALLI RUN members; investors and owner are given by staff.** Staff can give trees in any pool. | The client's rules; each is a per-pool setting so it can change without code. | 2 Dec 2026 |
| DEC-17 | **The owner's pool is a dividend, not a tree.** It is paid like the others but has no fruit and is reported on a dividend dashboard. | The owner's request: no tree gameplay for the owner. | 2 Dec 2026 |
| DEC-18 | **ALLI that backs the Garden counts as owed.** The Finance report counts Garden stakes that can be taken out against the ALLI the system holds, now and with every future unlock. | Executives need to see how much USDT and ALLI must be kept for every withdrawal and unstake. | 2 Dec 2026 |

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

### Incident 2026-11-29: a member's ALLI deposit was never credited

A member sent ALLI to their own deposit address (transaction `0x9afcfcf4…`, about 25 Nov). Nothing appeared in their
history, and the back office showed the address held more ALLI than had been credited.

- **Probable cause** (not confirmed: the chain cannot be read from the development environment). The watcher reads only
  blocks newer than the last one it scanned, so a deposit it skips stays skipped. ALLI watching went live on 24 Nov
  (migration 021). A deploy without `--workers` leaves the previous watcher, which looked only for USDT, running; an ALLI
  deposit that arrived while it ran was never seen. `scripts/deploy.sh` then only *suggested* restarting the workers, and
  its list of files the workers load was out of date.
- **Fix.** Merged 29 Nov 2026: ALLIAPP-Current #88 (DEP-6, SWP-5, REL-4, REL-5, DEC-12, migration 026).
- **State.** After the deploy, `npm run reconcile-deposits` reported "Checked 261 deposit addresses (USDT and ALLI). No
  missed deposits." That is consistent with the member having been credited by the watcher's own first check right after
  the restart, but it was not yet confirmed for this member (OPEN-9).

---

## 10. Not built

| Item | State |
|---|---|
| Garden, the parts after launch | Built: sections 4.12 and 6. **Not built:** the other daily activities (only the morning dew exists), the Garden Journal, cosmetics, commissioned art (the scenes are a code placeholder), a yield cap or reservoir, sending staked ALLI on chain, executing the buyback (it is only recorded), and the Garden card on the Today tab (still the old preview) |
| Market, quests, tournaments, NFT shoes, Gold position purchase | Not built. Shoe tier changes by membership, referrals or staff |
| On-chain token wallet in the app | Not on the live site (DEC-1). The app's wallet code is a placeholder with signing stubbed; the custody model (custodial, self-custody, MPC or WalletConnect) is undecided |
| ALLI card | Waitlist only; no issuer chosen |
| Native apps in the stores | Waiting on DUNS; `alli-app/docs/handoff/native-apps.md` |
| A staff tool to take ALLI out of a stake on a member's behalf, or to edit a stake after approval | Does not exist: reject and re-give, or the member unstakes |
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
- **OPEN-5** ~~**Password rules and attempt limits** before wide launch.~~ **Resolved 27 Nov 2026**: AUTH-7 to AUTH-9,
  SEC-7, DEC-11 (ALLIAPP-Current #83).
- **OPEN-6** **Run cycles against rewards.** One 200-step reward uses one run cycle (RUN-2), and a membership adds 30
  cycles (RUN-3). As configured, those 30 cycles pay for 30 rewards, which is 6,000 steps in total, not per day. The app
  shows a 6,000-step daily goal. Confirm which is intended; if the goal is per day, the cycles or the step ratio must
  change (see also `alli-app/README.md`, "The economics").
- **OPEN-7** **Premium-yield exposure** when Garden ships: treasury-funded emission needs a modelled liability first
  (`alli-app/docs/architecture.md` section 4).
- **OPEN-8** **Transfers between members** ship switched off (TRF-2). Before turning them on: legal and AML sign-off for
  user-to-user value transfer, and the limits (`minTransferUsdt`, `dailyTransferUsdt`, `minTransferAlli`,
  `dailyTransferAlli`).
- **OPEN-9** **Confirm the 29 Nov deposit is credited.** The member's page in the back office should list an ALLI
  deposit for transaction `0x9afcfcf4…`; or `pm2 logs allirun-deposits --lines 300 --nostream | grep "deposit check"`
  shows `deposit credited (deposit check)`. If neither, run `npm run credit-deposit -- <hash>` and report the finding here.

- **OPEN-10** **Switching the Garden on.** The starting split and prices are in `SETTING_DEFAULTS` and the client's sheet; confirm them,
  then follow the switch-on order in `docs/HANDOVER.md`. Until `gardenEnabled` is on, no sale pays any pool.
- **OPEN-11** **Where the OTC ALLI lives.** A Mango or Apple given for an OTC deal is a promise to return ALLI. Is it held
  in a client wallet, is it reconciled, and should the Finance report count it as held (it counts only the hot wallet,
  the treasury and unswept deposits)?
- **OPEN-12** **Garden commission levels** (`gardenCommission`) are empty. Who earns, how deep, percent or fixed, and does it
  apply to staff-given trees (paid in ALLI)?
- **OPEN-13** **Legal review** of an OTC token sale plus a staking product paid from other members' purchases (in Thailand,
  the SEC's digital-asset rules), before the Garden is opened to members.
- **OPEN-14** **Who counts as "current members"** for pool 1, and the visual direction and budget for the commissioned art.
  Pool 1 is whitelist only at the start; the art is a code placeholder.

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
| Sweep | Wait for the worker | The credited deposit is moved into the hot wallet; balances unchanged |
| Deposit check | Send ALLI to a deposit address while the watcher is stopped past that block, or run `npm run reconcile-deposits` after a deposit the watcher skipped | Credited once, within one check (10 minutes); an amount no transfer explains shows on the Dashboard and is e-mailed, and is not swept |
| Deploy | `scripts/deploy.sh` after a change under `src/` | Each stale worker restarted, still up, and the deposit watcher reports it watches USDT and ALLI |
| Password | Set `1` as a password; enter a wrong one five times | Refused with a reason; then locked 15 minutes, while the e-mailed code still signs in |
| Transfer | Turn `transfersEnabled` on, send USDT to another member | Debit and credit together, both notified; a repeat with the same `Idempotency-Key` moves nothing |
| Domain isolation | `curl` `/admin/` on a member host and on `ADMIN_HOST` | 404 and 200 |
| Garden pays at the sale | With the Garden on and a member staked in a pool, buy a membership as someone else | The staker's USDT balance rises by their share at once (GAR-2); the Garden report shows paid and kept |
| Garden rules | Stake in pool 1 as a member not on its whitelist; stake in pool 2 without a membership | Refused with the reason (GAR-4) |
| Collect all | Hold two plantings with fruit, set a collect-all fee, tap Collect all | The fee is taken in ALLI and both are picked up; one planting alone is free (GAR-11) |
| Finance report | Open **Finance report** with the wallets read | Owed against held for USDT and ALLI, with the surplus or the shortfall |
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
| Sweep | Moving a deposit address's credited tokens into the hot wallet |
| Deposit check | The watcher's periodic comparison of every deposit address on the chain with what was credited (DEP-6) |
| Transfer | An instant, final move of USDT or in-app ALLI between two members (section 4.11) |
| Change request | A requirement the client asks to change; recorded in the register in section 15 |
| xpub | Extended public key: derives addresses, cannot spend |
| Run cycle | A unit spent by a step reward; comes from a membership or is bought or given |
| Star | The reward unit earned by running; swappable for ALLI |
| Shoe tier | Leather, Silver or Gold: sets stars per reward and cycles per renewal |
| Generation | A level in the referral tree; level 1 is the direct sponsor |
| Self-custody wallet | A wallet whose keys only its owner holds. The platform does not provide one (DEC-1) |
| Recovery phrase | The 12 words from which a self-custody wallet and its private key can be rebuilt |
| Garden, pool, tree | ALLI staking (section 4.12): five pools, each a tree; a tree is one seed (1,000,000 ALLI) |
| Planting, stake | One staking or one gift of trees, with its own lock |
| Whitelist | Who may stake in a pool set to whitelist only (GAR-8) |
| Fruit, pick up | What a sale paid a staker since their last pick-up; picking it up shows it and moves no money (GAR-10) |
| Collect all | Picking up every planting's fruit in one tap, for an ALLI fee (GAR-11) |

---

## 14. Related documents and change log

- [`README.md`](../README.md): operation, deployment, every endpoint and setting in full, and the SSH cheat sheet.
- [`docs/HANDOVER.md`](HANDOVER.md): the owner's guide to running the system day to day.
- [`docs/handoff/live-site.md`](handoff/live-site.md): current state and traps for the next builder.
- [`docs/design/2026-11-25-internal-transfers.md`](design/2026-11-25-internal-transfers.md): why transfers work as they do.
- [`docs/garden-design.md`](garden-design.md): the Garden on this server; section 0 is what is built.
- [`docs/GITHUB-ISSUES.md`](GITHUB-ISSUES.md): how issues are logged in both repositories.
- alli-app: `README.md`, `docs/architecture.md`, `docs/referral-programs.md`, `docs/garden-staking-design.md`,
  `docs/project-spec.md`.

| Date | Change |
|---|---|
| 24 Nov 2026 | v1.0. First written specification. Records DEC-1 (no sign-up wallet) and the 2026-11-24 incident |
| 24 Nov 2026 | Commission roll-up option (COM-7, DEC-4); `npm run rollup-purchase`; `npm run set-sponsor` and the `manual` sponsor source (ACCT-3, DEC-10, migration 023). Commits `ca2e076`, `9e11b96`; #65 |
| 25 Nov 2026 | Transfers between members (section 4.11, DEC-9, migration 025); the platform is called ALLI APP (DEC-8); the deposit-address lookup. #77, #78, #81 |
| 25 Nov 2026 | A membership gives the run cycles of Silver (RUN-3); the Dashboard warns when the watcher is not watching ALLI. #76 |
| 27 Nov 2026 | Password rules and a lock (AUTH-7 to AUTH-9, SEC-7, DEC-11); staff unlock or reset a password and change a member's sponsor (ACCT-6, ADM-7); closes OPEN-5. #83 |
| 29 Nov 2026 | **v1.1.** The deposit check (DEP-6), sweeps of credited funds only (SWP-5), deploys restart stale workers (REL-4, REL-5, DEC-12), migration 026; the 2026-11-29 incident (OPEN-9). #88 |
| 29 Nov 2026 | Section 15 (keeping this spec current, change request register), `npm run docs:check`, `docs/HANDOVER.md`; the settings table now lists every setting. #89 |
| 30 Nov 2026 | Garden prices (1,000,000 ALLI and 100 USDT per seed, DEC-15); the Garden settings page in the back office; the Garden back end (migration 027), first as two trees. #91 |
| 2 Dec 2026 | **v1.2.** The Garden as five pools paid at every sale (GAR-1 to GAR-17, DEC-13 to DEC-18, migration 028); the web app rebuilt. #92, #93 |
| 2 Dec 2026 | Whitelists, trees given by staff, the admin-set ALLI for OTC trees and collect all with an ALLI fee (migrations 029, 030; `garden.whitelist`). #94 |
| 2 Dec 2026 | The back office regrouped (RUN, Garden, Members, Finance, System), the RUN, Garden and Finance reports, shoe tiers and sorting on Members (ADM-8, ADM-9). #95 |
| 2 Dec 2026 | The specification, the handover and the handoff brought up to date (CR-016). This change |
| 21 Dec 2026 | The front page without the runner photos, an animated hero, and seasonal themes switched from the back office (SITE-5, CR-017); the web app rebuilt |
| 22 Dec 2026 | A brief drop of the live deposit feed no longer raises a warning (ADM-10) |
| 22 Dec 2026 | The membership popups, join and expired (SITE-6, CR-021); the web app rebuilt |
| 23 Dec 2026 | Error Logs can be kept to named tech operators (ADM-10, CR-022) |
| 23 Dec 2026 | A way out of other apps' browsers for Google sign-in (CR-023); the web app rebuilt |
| 23 Dec 2026 | What a Garden tree comes out as, in ALLI or USDT, set per pool (GAR-19, CR-025); a button that hides the back-office menu (CR-026); the web app rebuilt |
| 23 Dec 2026 | Garden buy-backs: a notice to the holders, then a refund of what they paid (GAR-20, CR-027); Garden entries named in the app's USDT and ALLI history; the web app rebuilt |
| 24 Dec 2026 | Trees given by staff can be corrected after approval (GAR-21, CR-028) |
| 24 Dec 2026 | Older, larger trees can be split into today's size (GAR-22, CR-029) |
| 24 Dec 2026 | Correct works on every active tree and refunds deposits; Split is part of it (GAR-21, CR-030) |
| 24 Dec 2026 | One sorting system on every paged back-office list (ADM-12, CR-031) |
| 24 Dec 2026 | Sorting by dropdowns, and Garden trees shows one tree at a time (ADM-12, CR-032) |
| 24 Dec 2026 | Correct can skip the refund for a split stake (GAR-21, CR-034); the number of trees can be typed (CR-035) |
| 24 Dec 2026 | Member site: arrows between Garden trees, pull down to refresh from the home screen (CR-036) |
| 24 Dec 2026 | Animated themes for every season; each theme's dates and messages are edited in the back office; the step counter and the Garden's trees redrawn and dressed for the season; the web app rebuilt (SITE-5, CR-033) |

---

## 15. Keeping this specification current

The client changes requirements often. This document stays useful only if changing it is as cheap as changing the code,
so it follows a few rules, and a machine checks the ones a machine can.

### 15.1 Rules

1. **One change, one pull request, one spec edit.** A pull request that changes what the platform does edits the
   requirement it affects (or adds one) here and adds a row to the change log (section 14). The pull request template
   has the checkbox; a reviewer refuses one that skips it.
2. **A requirement says what is true now**, in a sentence or two that a test or a person can check. History goes in the
   change log, reasons in decisions (section 9).
3. **IDs are stable.** Never renumber. A new requirement takes the next free number in its prefix. One that
   no longer applies stays, starting with **Retired <date>:** and the reason, because commits, tests and reports refer
   to it. Never reuse a retired ID.
4. **Settings, permissions, tables and migrations are listed here too**: a setting is a row in section 5, a permission is
   named in ADM-2, a migration is counted in section 3 and the "start at" note in section 6. `npm run docs:check` fails
   when code has one of these and this file does not.
5. **Open questions go to section 11** with an ID until the client answers. The answer becomes a requirement or a
   decision, and the question is struck through with its date.
6. **Keep the client's request in their words** in the register (15.3): who asked, when, what.

### 15.2 When the client asks for a change

1. Add a row to the register (15.3), status **Requested**, with the date and the client's wording.
2. Search this file for the topic and list the requirement IDs it touches in the row.
3. Edit those requirements, or add new ones, **before** building. Where the wording matters, show it to the client:
   status **Agreed**.
4. Build it. Name the requirement ID in a test title where that reads naturally. Status **In progress**, then **Done**
   with the pull request number.
5. Add the change log row (section 14). Raise the version line: the minor number for a change, the date, and the pull
   request the text was written against.
6. If the change adds a setting, permission, script or migration, `npm run docs:check` says what is still missing.

### 15.3 Change request register

Newest last. Status: Requested, Agreed, In progress, Done, Dropped. "Source" says where the request was recorded; rows
before this section existed were reconstructed from the pull requests and say so.

| ID | Date | Source | Request | Requirements | Status |
|---|---|---|---|---|---|
| CR-001 | 24 Nov 2026 | PR history | A lapsed sponsor's share goes to the next active upline (optional) | COM-7, DEC-4 | Done (`ca2e076`, `9e11b96`) |
| CR-002 | 24 Nov 2026 | Owner, chat | Change one member's sponsor from the server, and keep it | ACCT-3, ACCT-6, DEC-10 | Done (#65) |
| CR-003 | 25 Nov 2026 | PR description ("owner request") | Members can send USDT and ALLI to each other; rename the platform ALLI APP | TRF-1 to TRF-6, DEC-8, DEC-9 | Done (#77, #78, #81); switched off until OPEN-8 |
| CR-004 | 27 Nov 2026 | PR history | Real password rules and a lock; staff can unlock or reset; staff can change a member's sponsor | AUTH-7 to AUTH-9, ACCT-6, ADM-7, DEC-11 | Done (#83) |
| CR-005 | 29 Nov 2026 | Owner, chat | Every server command in one place in the README | README | Done (#86) |
| CR-006 | 29 Nov 2026 | Owner, chat | A member's ALLI deposit was not credited: find the cause and make it impossible to repeat | DEP-6, SWP-5, REL-4, REL-5, DEC-12 | Done (#88); confirm OPEN-9 |
| CR-007 | 29 Nov 2026 | Owner, chat | Bring README, handoff and spec documents up to date, and make the spec easy to update when requirements change | Section 15, `docs/HANDOVER.md` | Done (#89) |
| CR-008 | 30 Nov 2026 | Owner, chat | "ALLI tree starts at 1,000,000 ALLI per seed and USDT tree starts at 100 USDT per seed" | GAR-1, DEC-15 | Done (#91, #93) |
| CR-009 | 30 Nov 2026 | Owner, chat | "I want the production admin panel to have Garden adjustment. Currently Garden only appears on demo" | ADM-2, GAR-1 to GAR-3 | Done (#91) |
| CR-010 | 1 Dec 2026 | Owner, chat | Build the Garden back end and the Garden screens in alli-app | GAR-1 to GAR-17 | Done (#91, #92; alli-app #78, #79) |
| CR-011 | 2 Dec 2026 | Owner, sheet and chat | Use the client's staking sheet as the condition for the pools (4 / 4 / 4 / 12 % of each sale, buyback, team); pay straight to the wallet, notify "fruit is ready", popup on pick-up; a fifth USDT tree that can be switched on and off; the unfilled part stays with the platform; Google Sheet of the numbers | GAR-1 to GAR-3, GAR-6, GAR-10, DEC-14 | Done (#93; alli-app #80) |
| CR-012 | 2 Dec 2026 | Owner, chat | "Change Coconut to Apple, Banana to Orange; remove the owner pool's tree gameplay and create a dividend/share dashboard report instead" | GAR-10, DEC-17 | Done (#93; alli-app #80) |
| CR-013 | 2 Dec 2026 | Owner, chat | A whitelist for each pool and a manual stake ("give a tree"); pool 1 for the client's OTC stakers, pool 2 for the public but they must be ALLI RUN members | GAR-4, GAR-7, GAR-8, DEC-16 | Done (#94; alli-app #81) |
| CR-014 | 2 Dec 2026 | Owner, chat | OTC users can unstake the amount admin set for them; many trees of one or several kinds; a button to collect all fruit with an admin-set fee in ALLI | GAR-7, GAR-9, GAR-11 | Done (#94; alli-app #81) |
| CR-015 | 2 Dec 2026 | Owner, chat | Regroup the admin side (RUN, Garden, Members, Finance, System) with executive report dashboards; shoe tier on Members with sorting; the USDT and ALLI to keep for withdrawals | ADM-8, ADM-9, DEC-18 | Done (#95) |
| CR-016 | 2 Dec 2026 | Owner, chat | Update handoff, handover and project spec to be up to date | This document, `docs/HANDOVER.md`, `docs/handoff/live-site.md` | Done (this change) |
| CR-017 | 21 Dec 2026 | Owner, chat | Remove the two people from the front page and make its header catch the eye; holiday themes (Christmas, New Year, Lunar New Year, Valentine's, Easter, Mother's Day, Father's Day, Summer, Autumn, Halloween, Thanksgiving) switched from the back office | SITE-5 | In progress (this change; alli-app branch `claude/dreamy-mccarthy-7zqz66`) |
| CR-018 | 22 Dec 2026 | Owner, chat | Collect error logs and show them in the back office, under System | ADM-10 | Done (this change) |
| CR-019 | 22 Dec 2026 | Owner, chat | Collect errors from the member app too | ADM-10 (alli-app ERR-1) | Done (this change) |
| CR-020 | 22 Dec 2026 | Owner, chat | Members report a problem from the page they are on, for staff to investigate | ADM-11 (alli-app ERR-2) | Done (this change) |
| CR-021 | 22 Dec 2026 | Owner, chat | A popup for people who are not members (benefits, price, link to buy) and for expired memberships (what they lose, link to renew) | SITE-6 (alli-app ACC-6) | Done (this change) |
| CR-022 | 23 Dec 2026 | Owner, chat | Error Logs only for the tech operator, not for other superadmins | ADM-10 | Done (this change) |
| CR-023 | 23 Dec 2026 | Owner, chat | Google sign-in for people who open links in LINE, Facebook, Instagram and X | AUTH-3 (alli-app ONB-7) | Done (this change) |
| CR-024 | 23 Dec 2026 | Owner, chat | A dropdown on each Garden pool to choose whether its trees are sold for ALLI or USDT | GAR-18, GAR-1, GAR-5, GAR-6 (alli-app GAR-4) | Done (this change) |
| CR-025 | 23 Dec 2026 | Owner, chat | Garden trees can be paid for in one token and come out as another, at an amount staff set (Orange: 50 USDT in, 500,000 ALLI out) | GAR-19, GAR-7, GAR-9, GAR-12 (alli-app GAR-4, GAR-8) | Done (this change) |
| CR-026 | 23 Dec 2026 | Owner, chat | A button to hide and show the back-office sidebar | ADM-8 | Done (this change) |
| CR-027 | 23 Dec 2026 | Owner, chat | Buy trees back from members (Cherry first, to make room for investors): a notice, then a refund of the deposit, forced and run by one staff member, as the community agreed | GAR-20, ADM-2 | Done (this change) |
| CR-028 | 24 Dec 2026 | Owner, chat | Fix trees staff gave by mistake (Orange: 2 given to each of two members instead of 1) | GAR-21, GAR-7 | Done (this change) |
| CR-029 | 24 Dec 2026 | Owner, chat | Divide 1 Orange tree of 1,000,000 ALLI into 2 of 500,000 for the earlier stakers | GAR-22 | Done (this change) |
| CR-030 | 24 Dec 2026 | Owner, chat | "Correct" as one general function for every Garden tree, instead of Split | GAR-21, GAR-22 | Done (this change) |
| CR-031 | 24 Dec 2026 | Owner, chat | A sorting system for the back-office lists | ADM-12 | Done (this change) |
| CR-032 | 24 Dec 2026 | Owner, chat | Sorting was hard to use: dropdowns for text, number and date order, and for the tree | ADM-12 | Done (this change) |
| CR-034 | 24 Dec 2026 | Owner, chat | Correct a tree without refunding, when a stake was split into another | GAR-21 | Done (this change) |
| CR-035 | 24 Dec 2026 | Client, through the owner | Members could not tell why Orange could not be bought; type the number of trees (alli-app CR-A16) | GAR-7 | Done (this change) |
| CR-036 | 24 Dec 2026 | Client, through the owner | Members could not find the other trees; no way to refresh when the site is opened from a phone's home screen. Arrows and names between trees, pull down to refresh (alli-app CR-A17, CR-A18) | SITE-1 | Done (this change) |
| CR-033 | 24 Dec 2026 | Owner, chat | Colourful, animated themes for every holiday and season on the app and the website; an admin page to switch each on or off, pick its From and To dates and edit its messages; holiday looks for the step counter and the Garden; prettier, moving trees | SITE-5 | Done (this change) |

### 15.4 What `npm run docs:check` verifies

It runs with `npm test` and in CI, needs no database, and fails with a list of what to fix when:

- a requirement or decision ID is defined twice, or referred to but never defined;
- a setting in `SETTING_DEFAULTS` or a permission in `PERMISSIONS` is missing from this file;
- section 3 does not say migrations run `001` to the highest one, or section 6 does not say Garden starts at the next
  number, or the handoff's "next migration" note is behind;
- an `npm run` script is missing from the README;
- a relative link in a document points at a file that does not exist.

It cannot tell whether a sentence is **true**. That is what rule 1 and the review are for.

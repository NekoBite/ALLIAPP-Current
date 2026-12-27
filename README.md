# ALLI APP (allirun.allicoin.io)

Backend and web UI for ALLI APP memberships. It covers:

- onboarding and sign-in: one email field, then a password or an emailed 6-digit code; Google sign-in (no wallet is made at sign-up: members deposit to their deposit address)
- usernames
- the referral tree
- custodial USDT balances on BNB Chain
- membership purchases with instant multi-generation commission

Admin settings are versioned and audited. The treasury address is protected.

**Specification:** what the platform must do, as numbered requirements, decisions and open questions, is in
[`docs/project-spec.md`](docs/project-spec.md). This README is how it works and how to run it.

**Running the live site:** every command you type on the server over SSH is in one place,
[Server commands (SSH cheat sheet)](#server-commands-ssh-cheat-sheet).

## Documentation

| For | File |
|---|---|
| The owner: what exists, daily checks, what to do when something breaks | [`docs/HANDOVER.md`](docs/HANDOVER.md) |
| What the system must do, with stable requirement IDs, decisions, open questions and the **change request register** (update it when the client changes a requirement: spec section 15) | [`docs/project-spec.md`](docs/project-spec.md) |
| A developer taking over: map of the code, invariants, traps | [`docs/handoff/live-site.md`](docs/handoff/live-site.md) |
| Issues to file in each repository | [`docs/GITHUB-ISSUES.md`](docs/GITHUB-ISSUES.md) |

Documentation is part of the change: a pull request that changes behaviour changes the spec row, the README and the
handoff in the same pull request. `npm run docs:check` (also run by `npm test`) fails when requirement IDs are duplicated
or undefined, a link is broken, the migration number is out of date, or a script or setting is not documented.

## What works today

| Area | Status |
|---|---|
| Onboarding and sign-in (design: Figma "01 Onboarding & Sign In"). One email field decides the road: a member with a password goes to the password screen, everyone else is emailed a 6-digit code (six boxes, paste fills all six, "Resend in 0:42" countdown). After a code: choose a password (**Skip** allowed; it is offered again at the next code sign-in, and can be set in Profile), then a username. **No wallet is made at sign-up** (see **No wallet at sign-up**). "Forget Password?" emails a code and then asks for a new password. Passwords need 8 to 128 characters with a letter and a number, and not a common or repeated one; five wrong passwords lock password sign-in on that account for 15 minutes (the emailed code still works; staff can unlock or reset). **Continue with Google** (see below). Member profile page (account details, change password) | Done |
| Referral links `/r/<username>`; sponsor set at sign-up. **No invite link: the default sponsor** (Settings → Default sponsor, e.g. Khomsan) | Done |
| Team tree for members: `GET /api/me/downline` gives each member an opaque `key` and the `parent` key of the member they joined under (`null` = under you), for the app's genealogy chart. No internal ids or emails | Done |
| Usernames: self-chosen, unique ignoring case, set once | Done |
| Per-user deposit address (HD-derived from an xpub; no keys on the server) | Done |
| Deposit watcher: credits USDT transfers once, after confirmations | Done |
| **ALLI deposits**: the ALLI token sent to a member's deposit address is added to the ALLI they hold in ALLI APP, next to ALLI from stars (see **ALLI deposits**) | Done |
| Buy membership from balance; time and run cycles stack (run cycles per renewal come from the member's shoe tier: Leather 1, Silver and Gold 30, set on Quests & Rewards) | Done |
| Extra run cycles add-on: per-run price, monthly cap, commission on percent levels | Done |
| Free run cycles: 1 for every new sign-up (setting, 0 = off), and manual add/remove by staff with the `members.run_cycles` permission (reason required, audited, member sees a note) | Done |
| Dashboard revenue = memberships + extra runs + withdrawal fees, shown per source | Done |
| Commission paid instantly to N generations, configurable; lapsed members skipped | Done |
| Admin API: prices, commission rates, durations; every change versioned and audited | Done |
| Treasury (**watch-only**: the client's own wallet, address only): the first address set in the back office (superadmin, typed twice) or on the command line; later changes need a superadmin, a wallet signature, a 24 h delay, email alerts, cancel | Done |
| **Hot wallet** (as on the old AURA RUN system): its key is on the server, only the treasury worker holds it; it pays withdrawals and all BNB gas, receives swept deposits, and moves what staff ask to the treasury (USDT, BNB, ALLI); BNB alert threshold (see **The hot wallet, the treasury, and sweeping**) | Done |
| **Notifications**: a bell in the app and HTML emails for new team members, commissions earned or missed, deposits, withdrawals, membership and its reminder, old AURA RUN accounts; **announcements** staff send to everyone, active/inactive members or one member; members can turn the optional emails off (see **Notifications and emails**) | Done |
| Member web UI: sign-in, username, balance, deposit, buy, invite link, team, history | Done |
| **Member site is the ALLI app** (web build of NekoBite/alli-app at `/`, demo at `/demo/`, previous page at `/classic`), see "The member site is the ALLI app" | Done |
| Withdrawals: request → admin approval → payout worker sends, with refunds on reject/cancel/failure | Done |
| **Sweeper**: moves deposits from members' deposit addresses to the hot wallet, sending each address its BNB gas from the hot wallet first (see **The hot wallet, the treasury, and sweeping**) | Done |
| Back office (dashboard, members, withdrawals, commissions, old accounts, announcements, issue reports, admin logs, error logs, commission config, settings, system wallet & gas, staff & roles) | Done |
| Maintenance mode, invite-only sign-up, member suspension, superadmin balance adjustment | Done |
| Step rewards: 1 star per 200 steps (per shoe tier), one run cycle per reward, leftover steps saved, auto-stop when cycles or the daily star limit run out (see **Runs and step rewards**) | Done |
| Alli stars: earned by runs, changed by staff with the `members.stars` permission, swapped for ALLI held in ALLI APP at a staff-set rate (see **Alli stars and the ALLI swap**) | Done |
| ALLI withdrawals: ALLI held in ALLI APP sent to members' wallets as the ALLI token, after staff review (see **Withdrawals**) | Done |
| **Deposit check**: every 10 minutes the deposit worker compares each deposit address on the chain with what was credited and credits anything the watcher missed; sweeps move only credited amounts (see **ALLI deposits**) | Done |
| **Transfers between members** (instant, final, free; off until staff turn it on) | Done, off |
| Password rules, a 15-minute lock after five wrong passwords, staff unlock and reset; staff can change a member's sponsor | Done |
| **Documentation kept in step with the code**: `npm run docs:check` (see **Documentation**) | Done |
| **The Garden**: ALLI staking in five pools, paid straight into stakers' wallets at every sale; whitelists, trees given by staff, collect all fruit, an owner dividend report; the back office grouped into RUN, Garden, Members, Finance and System with executive reports (see `docs/garden-design.md`, section 0, and the spec, section 4.12) | Done, **off until staff switch it on** |
| **Buying NFT shoes, Gold position, quests, tournaments** | **Not built** |
| **Old AURA RUN accounts**: archive read from the old admin panel (browser-console script), imported in the back office; members move their own (same email) or ask staff (made-up email); staff talk to them, check who they are and move the old account: shoe, sponsor and team; old ALLI and USDT balances do not move (see **Old AURA RUN accounts**) | Done |

## How the money works

- Each user has a deposit address `m/44'/60'/0'/0/<user id>`. The web server knows only the
  **xpub**, so it can derive addresses but cannot move funds. The deposit seed is read only by the
  treasury worker, which sweeps deposits into the hot wallet (see **The hot wallet, the treasury, and sweeping**).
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

## Old AURA RUN accounts

AURA RUN was the site before this one. Its vendor is gone; the only way to its data is its admin panel.

**1. Read the old panel (once, or again later for fresher figures).** In the alli-app repo,
`tools/aura-migration/console-archive.js` is pasted into the browser console of the old admin panel while signed in.
It reads every Members page, the whole Commissions ledger and every member's profile (sponsor, direct referrals,
balances, wallet, withdrawals, upgrades, transactions), resumes after a logout, and downloads
`aura-archive-<date>.json`. Steps are in that folder's README. The file holds personal data: keep it off chat and git.

**2. Import it.** Back office → **Old accounts** → **Import archive** (permission `members.legacy`). It fills
`legacy_members` (one row per old email) and `legacy_commissions` (the old ledger, history only). Importing again
updates the figures; an old account already moved keeps the figures it was moved with. Nothing moves by importing.

**3. Members bring their old account over.** After sign-up (and once for members already signed in), the app asks
"Were you an AURA RUN member?":
- **Same email.** The sign-in code proved the email, so the member presses **Move it to this account** and it moves
  at once (`legacyAutoClaim`, Settings), also when the old panel did not mark it Verified (`legacyAutoClaimUnverified`,
  on by default). It waits for staff instead when the archive does not have that account's profile page yet (sponsor
  and team unknown), or with a setting off.
- **Another email** (the old site took made-up addresses with no inbox). The member sends what they remember: the old
  email, the old wallet, who invited them, a phone or LINE ID. Account → Old AURA RUN account has the same form later.

**4. Staff answer requests: one button each.** Old accounts → **Requests** finds each request's old account
(`matchFor`) and shows one button in the row, with what the move will do under it ("Silver shoe · under @alli4289 ·
3 team members back · 30 days free"):
- **Approve & move** (green): a **certain** match. The old account has the member's own email, or the old email they
  typed is in the archive and the old wallet or old sponsor they gave matches it too. One click moves everything; the
  note is written for you ("Approved by …: old email and old wallet match").
- **Check & move** (amber): a **likely** match (only the old email, or only the old wallet). It opens both accounts
  side by side, with what matches marked; **Yes, move** moves it.
- **Ask for details**: no match. Sends the member a ready-made message asking for their old email, wallet, sponsor,
  join date and a screenshot, in the app and by email, and the request waits for their answer.

**Approve all certain matches (N)** above the list moves every certain one at once, after a confirm. The request's own
page has the same button at the top, plus the conversation, the other possible old accounts, a search of the archive,
**Move to this member…** (any account, with the parts to move; the note is optional) and **Reject**. An old account
can also be moved from the Archive tab without a request. An account whose profile page the archive lacks still moves
(shoe and free month); the next import fills in its sponsor and team, and **Old sponsors to fix** places them.

**What moves, and what does not.** The member's **team** (sponsor and downline) and **shoe tier** move. **Old
balances (ALLI and USDT) do not move**: they stay in the archive as a record only. **The AURA RUN wallet does not
move either**: the old vendor held its keys and is gone, and the member uses their ALLI APP wallet. The old wallet
address stays in the archive only to help staff recognise a member. The app and the move dialog say this.

**Sponsor and team come from the old profile page.** An archive read only partly (the console script's **Download
now**) has some members from the Members list alone: their sponsor and direct referrals are unknown, and the move
dialog says so. Import a fuller archive before moving such an account; the server refuses it unless staff tick
**Move it anyway**, and a member's own same-email move waits for staff. Once moved, a member's own sponsor cannot be
set from the archive later (their old team still comes back under them as those members move).

**What moving does** (`src/services/legacy.js`, one transaction, once per old account and once per member):
- Shoe tier, if the old one was higher.
- **Sponsor:** the member goes back under their old sponsor's ALLI account, if that person is here.
- **Team:** their old direct referrals who are already here come back under them.
- Sponsor and team changes touch only members the system placed: **no sponsor, the default sponsor** (also when they
  joined with the default sponsor's own invite link, the house link), or **an earlier old-account move**. A sponsor
  someone chose with anyone else's invite link is never replaced. A change that would make a loop is skipped. Each
  change is a `sponsor_changes` row, shown on the member in the back office.
- **When the old panel disagrees**, the member's own "Referred by" wins over another account's list of direct
  referrals: moving that other account does not pull them in.
- **Old sponsors to fix** (top of Old accounts, shown only when there is something): members who are not under their
  old sponsor although that sponsor is here now. This happens when the upline joins after them and never moves their
  own old account, or their move waits for staff. A superadmin puts them all back with one button, after a preview;
  members the rules above protect are listed separately with the reason.
- Commission already paid stays where it was paid; later purchases follow the new tree. Old commissions are not paid again.

**Migration campaign: a free month for Silver and Gold.** An old account whose AURA RUN tier was Silver or Gold
gets `legacyFreeMembershipDays` (Settings, 30 by default, 0 = off) of membership the moment it is moved: when the
member moves their own with the matching email, or when staff approve it. It is added to any membership already
running. No money moves and no commission is paid; the move dialog, the member's message and the request say so.

**The old team in the app.** Once a member's old account is moved, their downline (`GET /api/me/downline`, field
`oldTeam`) also lists their old AURA RUN team that is not in their ALLI APP team yet, as stand-ins with a status:
not on ALLI APP yet; signed up but old account not moved yet; or in another team (joined with someone else's invite
link). Each shows their username, or the old email masked, and whether their membership is active. Stand-ins are drawn
in the tree, but not counted in the team and earn nothing until the person is placed in the team.

Staff can untick any part in the dialog. Every move, message, import and rejection is in the audit log.

## Default sponsor

Everyone who signs up without an invite link (or with a link to a username that does not exist) is placed under the
**default sponsor**: Settings → **Default sponsor** (a username). Invite-only sign-up, when on, still refuses them.
Members who already have no sponsor are placed under it with **Place them under …** on the same card (superadmin),
or on the server:

```bash
npm run set-default-sponsor -- khomsan --place-existing   # the username, as chosen in the app
npm run set-default-sponsor -- --show
```

`users.sponsor_source` says how each sponsor was set (`invite`, `default`, `legacy`, `manual`); staff are never placed in the tree.

### Changing one member's sponsor

For a one-off correction, on the server (`<member>` and `<new sponsor>` are each a username or an email):

```bash
npm run set-sponsor -- <member> <new sponsor>                         # shows what would change; changes nothing
npm run set-sponsor -- <member> <new sponsor> --reason "why" --yes    # does it
```

Only that member's sponsor changes: their team stays under them and moves with them. Commission already paid stays where
it was paid; their later purchases pay the new upline (the preview lists who earns before and after). It refuses a loop
(the new sponsor is in the member's own team), the same person, and a member already under that sponsor, and warns when the
new sponsor has no active membership. The change is listed under **Sponsor changes** on the member's page in the back
office and in Admin Logs (`members.sponsor_changed`). A sponsor set this way (`manual`) is never replaced by the default
sponsor's placement or by moving an old AURA RUN account; only another `set-sponsor` moves it.

## Member pages never fail silently

After signing in or saving a password, the member page loads the account and its lists. Each list (team, history,
withdrawals, run cycles, stars) loads on its own: one that fails shows "Couldn't load this list. Try again" in its place, or
stays hidden if it is optional (run cycles, stars), and the rest of the dashboard still appears. If the account itself cannot
be loaded, the page shows "We couldn't load your account" with **Try again** and **Sign out**, instead of staying frozen on
the previous screen. A signed-out visitor (HTTP 401) still just sees the landing page, and maintenance mode still shows its own screen.

## Free and manual run cycles

Run cycles that are **not bought**, and the cycles runs use for stars (kind `reward`), live in `run_cycle_entries` (one signed row per change, with the member's total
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

## Runs and step rewards

The rules live in `src/services/runs.js`; the numbers are settings on the back office page **Quests & Rewards**
(`shoeTiers`, `maxStepsPerMinute`), versioned and audited like every setting.

- **Start** (`POST /api/me/runs`, optional `Idempotency-Key`) needs at least one run cycle but **uses none**. One run at a
  time: an earlier run still open is paid first (with the steps it last saved) and returned as `previous`. `402` with no
  cycles left, `403` if the member's shoe tier is paused or today's star limit is reached. The answer carries the run's
  rules (`stepsPerReward`, `starsPerReward`, `carryStart`, `runCycles`, `dailyStarsLeft`) so the app can count live.
- **Checkpoint** (`POST /api/me/runs/:id/checkpoint { steps }`, about every 30 s) saves the steps so far; pays nothing.
  Answers `limitReached` when the run can pay no more, and the app stops the run.
- **Finish** (`POST /api/me/runs/:id/finish { steps }`) pays it, once: every `stepsPerReward` steps (200 at launch) is one
  reward, which uses one run cycle and pays the tier's `starsPerReward` (Leather 1, Silver 1, Gold 2). At most as many
  rewards as the member has cycles, and at most what the tier's `dailyStarLimit` (stars per UTC day, 0 = none) leaves.
  Steps short of a whole reward are kept in `users.step_carry` (at most one reward's worth less one) for the next run.
  Recorded as a `reward` row in `run_cycle_entries` and a `run` row in `star_entries`.
- **Step limit:** `maxStepsPerMinute` caps credited steps by the time the run took. **0 = no limit**, the setting since
  migration 013: the client prefers the game easy to win.
- **Shoe tier** (`users.shoe_tier`, everyone starts on leather) is changed by staff in the member detail
  (`members.manage`, reason required, audited). Buying NFT shoes is not built.
- **Website test run:** the old `/classic` page's card links to the app's run screen; `source: "web"` is still accepted for
  members without a membership while `webTestRun` is on.
- **Not money, and no commission.** Running creates no ledger entry, purchase or commission.
- Rate limits on run and swap routes count per member session, not per IP, because runners share mobile-network IPs.

## Alli stars and the ALLI swap

A star is worth `starValue` USDT (default 1) of ALLI.

- `users.stars` and `star_entries` (one signed row per change, with the total after it). Kinds: `run` (earned),
  `swap` (spent), `admin_adjustment` (staff: **Adjust stars**, permission `members.stars`, reason required, `expected` for
  a stale "set to", limited by `maxStarAdjustment`, audited as `member.adjust_stars`).
- **Swap** (`POST /api/me/stars/swap { stars }`, `Idempotency-Key` required): whole stars, at least `swapMinStars`, for
  `stars × starValue ÷ alliPriceUsdt` ALLI, credited to `users.alli_balance` with an `alli_entries` row. Closed until staff
  set `alliPriceUsdt` above 0 and switch `swapEnabled` on (Quests & Rewards). `GET /api/me/alli` is the history.
- Sending that ALLI on-chain to the member's wallet is an ALLI withdrawal (see **Withdrawals**).
- Stars are integers everywhere (column `INT UNSIGNED`).

## ALLI deposits

Members can also deposit the ALLI token (BEP-20, `ALLI_ADDRESS`, default `0x823F…A1Fd` on mainnet) to **the same
deposit address** they send USDT to. It lands in the same ALLI balance as ALLI from stars (`users.alli_balance`), so the
app's Wallet and Wallet › ALLI show one total, with "from stars" and "deposited" underneath.

- The deposit watcher and the live feed ask for USDT and ALLI Transfer logs in **one** `eth_getLogs` / `eth_subscribe`
  (an address list), so watching ALLI costs no extra RPC calls. On a network with no ALLI contract only USDT is watched.
- Each ALLI transfer is one `alli_deposits` row (unique per transaction and log index, like `deposits` for USDT) and one
  `alli_entries` row of kind `deposit`, written with the member's row locked. The member gets an "ALLI deposit received"
  notice. `npm run credit-deposit -- 0xHASH` credits ALLI as well as USDT.
- `alli_deposits` is its own table so every USDT sum over `deposits` (dashboard, sweeps, free-tier withdrawals) stays USDT.
- `GET /api/me` has `alliSources: { stars, deposits }` (all-time totals) and `alliToken` (the contract members send).
- Free tier (`freeTierWithdrawals` off): a member who never bought a membership may withdraw the ALLI they deposited,
  less what they withdrew (`alliWithdrawals.ownLimit` in `GET /api/me`); ALLI from stars stays until they are a member.
- **Swept into the hot wallet** like USDT (migration 022, `sweeps.currency`): once a deposit address holds at least
  `SWEEP_MIN_ALLI` (1) ALLI, the treasury worker sends it gas if needed and moves its ALLI to the hot wallet, after any
  USDT at that address. ALLI withdrawals are paid from there. The back office (System Wallet & Gas) shows ALLI waiting
  to be swept and swept so far.
- **A deposit the watcher missed** (for example ALLI sent before the watcher looked for ALLI, which was before 021 was
  deployed and the workers restarted): Dashboard → **Credit a missed deposit**, permission `deposits.credit`. Paste the
  transaction hash from BscScan; it shows what it would credit, then credits it on confirm, audited with the staff
  member. Same rules as `npm run credit-deposit`: confirmations, deposit addresses only, never twice.
- **The deposit check** (`src/services/reconcile.js`) catches missed deposits by itself. The watcher only reads blocks
  newer than the last one it scanned, so a deposit it skipped stayed skipped: ALLI sent while an older watcher that only
  looked for USDT was still running was never credited. Every `RECONCILE_POLL_MS` (10 minutes) the watcher compares each
  member's deposit address on the chain (USDT and ALLI, read in batches through Multicall3) with what was credited and
  not swept yet. Where the chain holds more, it reads that one address's Transfer history from the member's sign-up and
  credits what is missing, the same way the watcher does: one credit per transaction and log, so nothing is ever
  credited twice. Anything it still cannot explain is shown on the Dashboard and emailed to superadmins once. Differences
  under `RECONCILE_MIN_USDT` (0.01) / `RECONCILE_MIN_ALLI` (1) are ignored. Run it now with
  `npm run reconcile-deposits` (a preview) and `-- --confirm` (credits).
- **Sweeps move only what was credited** (never the address's whole balance). Tokens at a deposit address that were never
  credited stay there, where the deposit check finds them, instead of being carried into the hot wallet unseen.
- **The member's own wallet** (made at sign-up, keys in their browser) is not a deposit address: ALLI sent there stays
  theirs and is never credited. The web server reads its ALLI on chain (`src/lib/chainReader.js`, `BSC_RPC_URL`, cached
  a minute per address) so the member sees it on Wallet and Wallet › ALLI (`GET /api/me/alli-wallet`), with a pointer to
  the deposit address, and staff see it on the member's page.

### ALLI in the back office

- **Dashboard → ALLI**: held by members (what the system owes in ALLI), deposited, withdrawn (sent, net of fee; and on
  its way), swept and still at deposit addresses, swapped from stars. All time, with this period's deposits and
  withdrawals. ALLI withdrawal fees are reported here, not in USDT revenue.
- **Members** list: an ALLI column (each member's ALLI held in ALLI APP).
- **Member page**: ALLI held, deposited, withdrawn, and in their own wallet on chain; the ALLI at their deposit address
  on chain (with a warning when it is more than was credited: a missed deposit); and the ALLI history with each
  transaction. Withdrawals show their currency.

## Transfers between members

Members can send USDT or ALLI to each other by username (`GET /api/me/transfers/lookup`, `POST /api/me/transfers`,
history in `GET /api/me/transfers`). It is a book entry: instant, final, free, and nothing moves on the chain. It is
**off** until staff turn on **Settings → Transfers between members** (`transfersEnabled`); decide that with legal advice
first. A free-tier member's rules and the limits are in the spec (section 4.11, `TRF-1` to `TRF-6`) and the design note
`docs/design/2026-11-25-internal-transfers.md`.

## Withdrawals

```
member requests ──► pending_review ──admin approves──► approved ──worker signs──► sending ──confirmed──► sent
                         │                                 │                         │
                         ├─ member cancels ─► cancelled    └─ admin rejects ─►       └─ reverted / dropped ─► failed
                         └─ admin rejects ──► rejected         rejected
                                     (rejected, cancelled and failed are refunded in full)
```

- **ALLI withdrawals.** Members send ALLI held in ALLI APP (from swapping stars) to their own wallet: Settings →
  Withdrawals → "ALLI withdrawals" (off by default; minimum, fee and 24-hour limit in ALLI). Same table, review and
  payout worker as USDT (`withdrawals.currency` = `ALLI`); the ALLI leaves and comes back through `alli_entries`, every
  ALLI withdrawal waits for review (USDT auto-approve does not apply), and the worker pays it in the ALLI token from the
  hot wallet, which needs ALLI and BNB for gas. Moving ALLI to the treasury keeps what approved ALLI withdrawals need.
  With the free-tier switch off, a member who never bought a membership cannot withdraw ALLI (none of it is deposited).
- **Free tier and credit they did not deposit** (Settings → Withdrawals, "Free tier may withdraw credit they did not
  deposit"). Off: a member who has never bought a membership may withdraw only USDT they deposited themselves (their
  deposits, less what they withdrew and spent). Commission, staff adjustments and old-account credit stay in their
  balance until they buy a membership, so accounts made only to farm free credit cannot cash it out. A free month from
  the migration campaign is not a purchase. On (the default) changes nothing.
- **The amount leaves the balance when the request is made**, so the same money can't be spent
  or withdrawn twice. The user receives `amount − fee`, and the fee stays with the platform.
- **Checks on each request:**
  - Withdrawals must be switched on.
  - The amount must be at least the minimum, and the user's withdrawals must stay within the
    24-hour limit.
  - The destination must be a valid address. The USDT contract and ALLI APP's own deposit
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
- **The payout wallet is the hot wallet.** Withdrawals are paid from it, and it is also the gas tank (see
  **The hot wallet, the treasury, and sweeping**). Swept deposits flow into it, so it refills itself.

## The hot wallet, the treasury, and sweeping

As on the old AURA RUN system (the client's request), there are **two wallets**:

| | Hot wallet | Treasury |
|---|---|---|
| What it is | A wallet made for ALLI APP, whose key is on the server | The client's own wallet. **Watch-only**: only its address is stored |
| Key | `.env.payout` (`PAYOUT_PRIVATE_KEY`), read only by the treasury worker | Never on the server. Can be a hardware wallet |
| Does | Pays withdrawals, pays all BNB gas, receives swept deposits, moves funds to the treasury when staff ask | Holds the reserves. The client sends BNB or USDT back to the hot wallet when it runs low |
| Set by | `npm run hot-wallet -- new` (makes a key, writes it to `.env.payout`, never prints it) | Back office, **System Wallet & Gas** (first time: typed twice; after that a signature from the new wallet and a 24 h wait) |

- **One process holds the hot wallet's key**: the treasury worker (`npm run worker:payouts`, PM2 `allirun-payouts`). The
  web server never sees it. `npm run hot-wallet -- address` prints its address.
- **Withdrawals** are paid from the hot wallet, as described under Withdrawals.
- **Move to treasury** (`src/services/hotwallet.js`). A superadmin, recently signed in, asks for an amount of USDT, BNB or
  ALLI; every superadmin is emailed; the worker sends it, the same way it sends a withdrawal (saved before broadcast,
  re-broadcast as is after a crash). It **always goes to the current treasury address**: no address is typed, so a
  stolen admin session cannot send funds anywhere else. The worker refuses a move that would leave less USDT than the
  approved withdrawals need, or less than `PAYOUT_MIN_BNB` of BNB. A waiting move can be cancelled.
- **BNB alert threshold** (System Wallet & Gas → Edit; setting `hotWalletAlertBnb`, 0.02 by default): below it, every
  superadmin is emailed once and the page turns red. It re-arms when the hot wallet is topped up.
- **Balances**: the worker reads the BNB, USDT and ALLI of both wallets from the chain every 30 seconds
  (`WALLETS_POLL_MS`) for the back office. ALLI is ALLICOIN (`ALLI_ADDRESS`, the mainnet contract by default; none on
  testnet).
- **Sweeping** (`src/services/sweeps.js`). Members deposit USDT (and ALLI, swept the same way after the USDT) to their own deposit addresses. The worker, when no
  withdrawal needs the hot wallet, takes the oldest member with unswept deposits whose address holds at least
  `SWEEP_MIN_USDT`:
  1. If the address has too little BNB for the transfer, the hot wallet sends it exactly what the transfer costs plus
     `SWEEP_GAS_BUFFER_PERCENT` (20%), and waits for that to confirm.
  2. The address sends its credited USDT (never more: see "The deposit check") to the hot wallet, signed with its key
     from the deposit seed (`DEPOSIT_MNEMONIC`).
  3. Once confirmed, the member's deposits are marked swept. Member balances do not change: they are the ledger's.
- **Never twice, one at a time.** Every transaction is saved before it is broadcast and re-broadcast as is after a
  crash. A transfer that reverts or is dropped is tried again, up to `SWEEP_MAX_ATTEMPTS`, then waits for staff ("Needs
  staff"). The hot wallet signs one thing at a time: a withdrawal, a gas transfer and a move to the treasury each wait
  for the others, so two never take the same nonce.
- **Safety checks**: sweeping stays off unless the seed gives exactly the addresses of `DEPOSIT_XPUB`, and it stops if a
  member's stored deposit address is not the one the seed gives.
- **The back office** (System Wallet & Gas) shows both wallets with their BNB, USDT and ALLI, the BNB alert threshold,
  the moves to the treasury, the worker's last message, and the settlement/sweep history with each transaction.
- **The risk this takes on**: what is in the hot wallet sits next to a key on the server. Keep the server locked down,
  keep `.env.payout` at `chmod 600` with a backup offline, and keep only a few days of withdrawals in the hot wallet:
  move the rest to the treasury.

Settings (`.env`): `SWEEP_MIN_USDT` (1), `SWEEP_MIN_ALLI` (1), `SWEEP_GAS_BUFFER_PERCENT` (20), `SWEEP_MAX_ATTEMPTS` (3), `SWEEP_CONFIRMATIONS`
(as `PAYOUT_CONFIRMATIONS`), `SWEEP_POLL_MS` (60000: how often to look for new deposits when idle), and
`PAYOUT_MIN_BNB` (0.005: the hot wallet never spends its last BNB on gas).

## Notifications and emails

Members see notices under the **bell** on Today (`GET /api/me/notifications`), and most are emailed too. Emails are
HTML (`src/lib/emails.js`: the ALLI APP header and logo, one card, a button to the screen it is about) with a plain-text
version.

| Notice | Who | Email |
|---|---|---|
| New member in your team | the sponsor (invite link or default sponsor); the new member's email is masked | optional |
| You earned X USDT | each upline paid commission (on extra runs: in the app only) | optional |
| You missed X USDT | an upline skipped because their membership lapsed | optional |
| Membership active until … | the buyer | always |
| Your membership ends soon | 3 days before it ends, once per period | optional |
| X USDT deposit received | the member | always |
| Withdrawal sent / failed / not approved | the member | always |
| About your old AURA RUN account | the member (staff message, moved, not moved) | always |
| Announcements | who staff choose | optional, if staff tick email |

- **Optional** emails can be turned off by the member (Account → Notifications); the notice still shows under the bell.
  Sign-in codes are always emailed at once (a dedicated design with the code large).
- **Announcements** (back office → Announcements, permission `notifications.send`): to all members, members with or
  without an active membership, or one member (by username or email); title, message, the screen it opens, and
  whether to email. It shows how many it reaches before sending, and afterwards how many read it.
- **Emails wait in an outbox** (`email_outbox`) and the web server sends them in the background, `EMAIL_BATCH` (20)
  every `EMAIL_POLL_MS` (5000 ms), three tries each. Run **one** web process. Without `SMTP_URL` they are written to the
  log instead. Old AURA RUN accounts often have made-up emails: those simply bounce.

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

- **What is live in the app:** sign-in (code, password, Google), the USDT
  balance, deposits, memberships, extra run cycles, withdrawals, username, password, the team and
  commission, and **runs that pay a star per 200 steps** with the live star counter, plus the
  star → ALLI swap and the ALLI balance (see **Runs and step rewards**). Steps are counted in the
  browser from the phone's motion sensor.
- **Coming soon in the app:** Market, quests, NFT shoes, the card. The **Garden** is built but off until staff switch it on (it shows "Garden is almost ready"). (The on-chain token
  wallet is not on the live site at all: see **No wallet at sign-up**.) Their screens are shown blurred behind a "Coming soon" cover, with nothing tappable.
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
- **Onboarding / sign-in** follows the Figma frames: email, code, choose password, enter password, username (no "wallet ready": see below), with an "Invited by" banner on invite links. Facebook and X buttons from the frames are not built.
- **No wallet at sign-up.** Until November 2026 the site made a wallet in the member's browser at sign-up and
  showed its recovery phrase and private key once ("Your wallet is ready"); only the address was saved
  (`users.wallet_address`). The site had no way to use that wallet, nothing credited tokens sent to it, and a member
  who sent ALLI to it without keeping the phrase lost it: no one, including us, can move it. The screen is gone (app
  and `/classic`); `GET /api/me` always says `onboarded: true`. `POST /api/me/wallet-ready` still accepts an address
  from an app build left open in a browser. Members who already have a `wallet_address` keep it on record (the back
  office shows it and its on-chain ALLI, for support); the app no longer shows it or fills it into withdrawals.
  Deposits go to the member's **deposit address**, which the Wallet tab's "Your wallet" row shows and copies.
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

### Sessions in the native app

The web build's session is the httpOnly `sid` cookie and stays so. The native ALLI app (alli-app, `EXPO_PUBLIC_DATA_SOURCE=allirun`
on Android or iPhone) uses the **same sessions** but carries the token itself:

- It sends `X-Alli-Client: app` on sign-in (`/api/auth/verify`, `/api/auth/login`). Only then does the answer carry
  `token` in the body, and no cookie is set. Without that header (the web build) the token is never in a body.
- Every later call sends `Authorization: Bearer <token>`. The server reads a bearer header first, then the cookie
  (`src/lib/session.js`). Sign-out, password changes and suspensions treat it exactly like a cookie session.
- **Google:** the app opens `/api/auth/google?app=1&cc=<PKCE challenge>` in the phone's browser. The callback sets no
  cookie; it sends the browser to `alli://auth?c=<one-time code>` (or `alli://auth?e=<key>` on a refusal or cancel). The
  app swaps the code and its PKCE verifier for a token at `POST /api/auth/app/exchange`. Codes live two minutes and work
  once; a wrong verifier burns the code (`app_sign_in_codes`, migration 019). It uses the same Web OAuth client: nothing
  to change in Google Cloud Console.

## Back office

The back office runs at **`https://admin.allicoin.io/`**, served by the same app.

- **Tech operators:** `TECH_OPERATOR_EMAILS` in `.env` (staff emails, separated by commas) keeps **Error Logs** to those
  people. Nobody else sees the page, other superadmins included, and it cannot be changed from the back office. Warnings
  about money (deposits, wallets) stay on the Dashboard for everyone who can open it. Restart the web server after a change.
- **Separate domain:** when `ADMIN_HOST` is set, the back-office page and admin API answer **only** on
  that domain. The member site can't reach them, and the back office can't serve member pages.
  Session cookies are per domain, so a member session never carries into the back office.
- **Sign-in:** staff sign in with an email and a password, or with an emailed 6-digit code (the same screens as
  the member site: email first, then password or code). After a code, staff are offered a password (**Skip** is
  allowed) and are asked again at the next code sign-in. There is no two-factor step. Staff passwords follow the same rules as members' (8 to 128 characters, a letter and a number, not a common one) and the same 15-minute lock after five wrong tries, but **a weak staff password is still a way into the back office**: use a long one. Safeguards that do apply: setting or changing a staff password (even the first) needs an emailed code from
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
  | `audit.view` | Admin logs and CSV export; Error Logs too, unless `TECH_OPERATOR_EMAILS` names who sees them |

- **Guards:** a superadmin can't demote or suspend themselves, and the last superadmin can't be
  removed. Every staff action goes to the audit log.
- **Customising:** the page is `public/admin/index.html`, a single file with no build step. The
  colours are CSS variables at the top of the file, and each page is one function listed in `PAGES`.

## Admin

Make the first superadmin from the server shell. They must have signed in once first:

```bash
npm run make-superadmin -- client@example.com
```

Set the treasury once, before launch: in the back office, **System Wallet & Gas → Treasury Wallet** (a superadmin,
recently signed in, types the address twice; every superadmin is emailed), or on the server. It is the client's own
wallet and is **watch-only**: only the address, never its key.

```bash
npm run set-initial-treasury -- 0xClientTreasuryAddress
```

Admin API (`/api/admin/*`, cookie session):

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /me` | any staff | Session info |
| `GET /dashboard?from=&to=` | finance.view | Totals, period financials, daily revenue, payout wallet |
| `GET /reports/run`, `/reports/finance` | finance.view | The executive reports: RUN, and what members are owed against what the system holds |
| `GET /reports/garden` | garden.view | The Garden report: pools, ALLI staked and unlocking, buyback and team |
| `GET /members?q=&status=&from=&to=&tier=&sort=&page=`, `GET /members/tiers`, `GET /members/:id` | members.view | Member search and detail (ledger, upline, downline); shoe tier, ALLI in the app and staked; filter by tier and sort by any column; the summary by tier |
| `GET /garden/trees`, `/garden/pools`, `POST /garden/dry-run` | garden.view | Every stake, each pool's totals, and what a sale would pay now |
| `POST /garden/plant` `{pool, member, seeds, alliAmount?, lockUntil?, otcRef, reason, note?}` | garden.plant | Give a member trees in any pool (waits for a second staff member) |
| `POST /garden/plant/:id/approve`, `/reject` | garden.approve | Approve or reject trees given by staff (not by the person who gave them) |
| `GET /garden/whitelist?pool=`, `POST /garden/whitelist`, `DELETE /garden/whitelist/:pool/:userId` | garden.view, garden.whitelist | Who may stake in a whitelist-only pool |
| `POST /members/:id/suspend` `{reason}`, `/restore` | members.manage | Suspend or restore an account |
| `POST /members/:id/adjust` `{amount, reason}` | superadmin | Manual balance correction through the ledger |
| `POST /deposits/credit-tx` `{txHash}` | deposits.credit | Credit one missed deposit by transaction hash (preview first) |
| `POST /members/:id/password-unlock`, `/password-reset` | members.manage | Lift a password lock; make the member sign in with an emailed code and choose a new password |
| `POST /members/:id/sponsor` `{sponsor, preview, reason}`, `GET /sponsor`, `POST /sponsor/place-unsponsored` | members.view to preview, members.manage to apply, superadmin to place | Change a member's sponsor with their team; overview and placing members who have none |
| `POST /members/:id/run-cycles`, `/stars`, `/shoe-tier`, `GET /members/:id/team` | members.run_cycles, members.stars, members.manage, members.view | Manual run cycles and stars, shoe tier, team by generation |
| `POST /run-cycles/bulk` | members.run_cycles | Add run cycles to many members |
| `POST /sweeps/run` | superadmin | Sweep credited deposits now |
| `POST /treasury/initial` | superadmin | Set the first treasury address |
| `GET/POST /legacy/*` (`import`, `archive`, `requests`, `requests/:id/{messages,approve,ask-details,reject}`, `requests/approve-certain`, `preview`, `apply`, `sponsor-repairs`) | legacy permission | Old AURA RUN accounts (see **Old AURA RUN accounts**) |
| `GET /commissions?generation=&from=&to=&q=` | finance.view | Commission history |
| `GET/PUT /settings`, `GET /settings/history` | commission.edit / settings.edit | Changing commission keys needs `commission.edit`, others need `settings.edit` |
| `GET /wallet`, `GET /treasury` | wallet.view | Hot wallet and treasury balances, queue, moves, sweeps, unswept deposits |
| `POST /hot-wallet/transfers` `{token, amount}`, `POST /hot-wallet/transfers/:id/cancel` | superadmin | Move USDT, BNB or ALLI from the hot wallet to the treasury |
| `GET /notifications`, `POST /notifications/preview`, `POST /notifications` `{audience, member, title, body, link, email}` | notifications.send | Announcements |
| `GET/POST /staff`, `PATCH /staff/:id`, `POST /staff/:id/suspend`, `/restore` | superadmin | Staff and permissions |
| `GET /audit`, `GET /audit.csv` | audit.view | Admin logs and export |
| `POST /treasury/challenge` → `POST /treasury/change` | superadmin | Request a change (signature) |
| `POST /treasury/:id/cancel` | superadmin | Cancel during the waiting period |
| `GET /withdrawals?status=pending_review` | withdrawals.process or finance.view | Review queue, with each user's deposit and commission totals |
| `POST /withdrawals/approve` `{ids}` | withdrawals.process | Approve |
| `POST /withdrawals/:id/reject` `{reason}` | withdrawals.process | Reject and refund; the user sees the reason |

Member API (`/api/me/*`, cookie session), beyond the ones described in their sections: `PUT /username`, `PUT /password`,
`POST /membership`, `POST /extra-runs`, `GET /transactions`, `GET /withdrawals`, `POST /withdrawals/:id/cancel`,
`GET /transfers`, `GET /transfers/lookup`, `POST /transfers` (members to members, see **Transfers between members**),
`GET /garden`, `GET /garden/picks`, `GET /garden/dividends`, `POST /garden/stake`, `/garden/usdt`, `/garden/stakes/:id/unstake`, `/garden/pick-up` (the Garden, see the spec, section 4.12),
`GET /notifications`, `POST /notifications/read`, `PUT /notifications/email`, `GET /legacy`, `POST /legacy/claim`,
`/legacy/requests`, `/legacy/requests/:id/messages`, `/legacy/dismiss`, `/legacy/read`. Sign-in: `/api/auth/start`,
`/request-code`, `/verify`, `/login`, `/logout`, `/google`, `/app/exchange`.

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
  "extraRunMaxPerMonth": 30,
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

## Clearing member accounts before launch

`npm run reset-for-launch -- --keep <email> --keep <email>` deletes every member account except the emails given;
every staff account stays. It is a dry run until `--confirm`: it prints who stays, how many go, and the rows it would
delete per table. Back the database up first. In one transaction it deletes each removed member's sessions,
notifications, runs, run-cycle and star history, ALLI entries, purchases and the commission rows they paid, deposits,
sweeps, withdrawals, ledger and balance, old-account requests and sponsor history; old AURA RUN accounts they had moved
become movable again; a kept member whose sponsor goes is left with no sponsor. Kept accounts keep their own balance
and ledger (the report says how much commission they earned from removed members). The audit log stays.

It refuses, unless `--force`, while a member to be removed still holds USDT or ALLI, has a withdrawal in flight or a
deposit never swept, and lists them: removing them strands that money. Deposit addresses come from the user id, which
is never reused, so a removed member's address is never handed to someone else.

## Server commands (SSH cheat sheet)

Every command you run by hand on the live server. Sign in and go to the app folder first; everything below runs from
there:

```bash
ssh root@<server IP>
cd /home/allirun.allicoin.io/app
```

Commands that change money or members **show what they would do first and change nothing** until you add `--confirm` or
`--yes`. Run the preview, read it, then run it again with the flag. `<…>` is a placeholder: replace it, brackets and all.

### Deploying and the three processes

The live site runs on PM2. Moving it to Docker is prepared but not done: see [docs/docker.md](docs/docker.md).

| What | Command |
|---|---|
| See what a deploy would bring (changes nothing) | `scripts/deploy.sh --dry-run` |
| Deploy (backup, pull, install, migrate, restart the web process and every worker running older code, check them all, roll back the code on failure) | `scripts/deploy.sh` |
| Deploy and restart the workers even if their code did not change | `scripts/deploy.sh --workers` |
| Deploy without touching the workers (not recommended) | `scripts/deploy.sh --no-workers` |
| Is everything running? (`allirun-web`, `allirun-deposits`, `allirun-payouts` should be `online`) | `pm2 list` |
| Last lines of a process's log (add `--err` for errors only) | `pm2 logs allirun-deposits --lines 30 --nostream` |
| Restart one process | `pm2 restart allirun-web` (or `allirun-deposits`, `allirun-payouts`) |
| Remember the process list across reboots (after any start or delete) | `pm2 save` |
| Apply database migrations by hand (a deploy does this) | `npm run migrate` |

Never `git pull` by hand: `scripts/deploy.sh` does it. After a deploy it says, for each worker, whether it was
restarted and stays up, and which tokens the deposit watcher watches; read its WARNING lines. If a process is missing
from `pm2 list`, start it (once):

```bash
pm2 start src/server.js --name allirun-web
```
```bash
pm2 start src/workers/deposits.js --name allirun-deposits
```
```bash
pm2 start src/workers/payouts.js --name allirun-payouts --node-args="--env-file=.env.payout"
```
```bash
pm2 save
```

A process that keeps restarting (`errored`, a high `↺`) says why in `pm2 logs <name> --err --lines 20 --nostream`. The
usual cause is a missing setting in `.env` (`BSC_RPC_URL`) or `.env.payout` (`PAYOUT_PRIVATE_KEY`).

### Staff, sponsors and members

| What | Command |
|---|---|
| Make someone a superadmin (they must have signed in once) | `npm run make-superadmin -- <email>` |
| Set the default sponsor (sign-ups without an invite link) | `npm run set-default-sponsor -- <username>` |
| …and place everyone who has no sponsor under them | `npm run set-default-sponsor -- <username> --place-existing` |
| Who the default sponsor is, and how many have no sponsor | `npm run set-default-sponsor -- --show` |
| Change one member's sponsor: preview | `npm run set-sponsor -- <member> <new sponsor>` |
| …do it | `npm run set-sponsor -- <member> <new sponsor> --reason "<why>" --yes` |
| Correct a past purchase's commission (roll up past a lapsed sponsor): find the purchase | `npm run rollup-purchase -- --buyer <username>` |
| …preview | `npm run rollup-purchase -- --purchase <id>` |
| …do it | `npm run rollup-purchase -- --purchase <id> --confirm` |

A member or sponsor is a username (with or without `@`) or an email. See **Changing one member's sponsor**.

### Wallets: the hot wallet and the treasury

| What | Command |
|---|---|
| Make the hot wallet (its key goes into `.env.payout`, never shown; prints the address to send BNB to) | `npm run hot-wallet -- new` |
| The hot wallet's address | `npm run hot-wallet -- address` |
| Set the treasury the first time (the client's own wallet, address only; or System Wallet & Gas in the back office) | `npm run set-initial-treasury -- <0x address>` |

After `hot-wallet -- new`: back up `.env.payout` offline, send the address about 0.1 BNB, then
`pm2 restart allirun-payouts`. Later treasury changes are made in the back office (a signature from the new wallet and
a 24 h wait). To check the settings the workers need, without printing any secret:

```bash
node --env-file=.env --env-file=.env.payout -e "const e=process.env;console.log('BSC_RPC_URL:',e.BSC_RPC_URL?'set':'MISSING');console.log('PAYOUT_PRIVATE_KEY:',/^0x[0-9a-fA-F]{64}$/.test(e.PAYOUT_PRIVATE_KEY||'')?'a real key':'MISSING or not a key');console.log('DEPOSIT_MNEMONIC:',e.DEPOSIT_MNEMONIC?'set (sweeping on)':'not set (sweeping off)')"
```

### Deposits a member says did not arrive

| What | Command |
|---|---|
| One deposit, by its transaction hash: preview (says whose deposit address it went to, and the token) | `npm run credit-deposit -- <0x transaction hash>` |
| …credit it | `npm run credit-deposit -- <0x transaction hash> --confirm` |
| The deposit check now (every deposit address against what was credited): preview | `npm run reconcile-deposits` |
| …credit what it finds | `npm run reconcile-deposits -- --confirm` |
| Every ALLI deposit the watcher missed since a block: preview | `npm run backfill-alli -- --from-block <block>` |
| …credit them | `npm run backfill-alli -- --from-block <block> --confirm` |

The same single-deposit credit is in the back office: **Dashboard → Credit a missed deposit**. Both are safe to run twice
and while the watcher runs: a deposit is credited once. To turn a date into a block number (replace the date):

```bash
node --env-file=.env -e "import('ethers').then(async({JsonRpcProvider})=>{const p=new JsonRpcProvider(process.env.BSC_RPC_URL);const t=Date.parse(process.argv[1])/1000;let lo=0,hi=await p.getBlockNumber();while(lo<hi){const m=Math.floor((lo+hi)/2);const b=await p.getBlock(m);if(b.timestamp<t)lo=m+1;else hi=m;}console.log('block',lo)})" 2026-11-24
```

To make the watcher re-scan everything (USDT and ALLI) from a block, put `DEPOSIT_START_BLOCK=<block>` in `.env`, clear
its position, and restart it. Nothing is credited twice.

```bash
node --input-type=module -e "import {loadConfig} from './src/config.js'; import {createPool} from './src/db.js'; const db=createPool(loadConfig().db); await db.query(\"DELETE FROM worker_state WHERE name='deposits.last_block'\"); console.log('scan position cleared'); await db.end();"
```
```bash
pm2 restart allirun-deposits --update-env && pm2 save
```

### Documentation

| What | Command |
|---|---|
| Check that the docs agree with the code (requirement IDs, links, migration numbers, scripts, settings) | `npm run docs:check` |

### Database backup

`scripts/deploy.sh` backs the database up before every deploy. For one by hand (it asks for the database password from
`.env`):

```bash
mysqldump -u <DB_USER> -p --single-transaction <DB_NAME> | gzip > ~/allirun-$(date +%F-%H%M).sql.gz
```

### Before launch only (deletes members)

| What | Command |
|---|---|
| Delete every member account except the ones kept: preview | `npm run reset-for-launch -- --keep <email> --keep <email>` |
| …do it (back up first) | `npm run reset-for-launch -- --keep <email> --keep <email> --confirm` |

See **Clearing member accounts before launch**. The testnet copy of the site has its own commands: **Testnet dry run**.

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
4. **Give the treasury worker its keys**, in a **separate** file that only it (`allirun-payouts`) reads: the hot
   wallet's key, and the deposit seed for sweeping. Make a new hot wallet (the key goes into `.env.payout` and is never
   shown; it prints the address):
   ```bash
   npm run hot-wallet -- new
   ```
   Then add the deposit seed (paste it when asked: nothing shows, and nothing goes into the shell history):
   ```bash
   read -rsp 'Deposit seed (12 words): ' M; echo; printf 'DEPOSIT_MNEMONIC=%s\n' "$M" >> .env.payout; unset M
   ```
   Check both (prints the hot wallet's address and whether the seed matches `DEPOSIT_XPUB`, never the secrets):
   ```bash
   node --env-file=.env --env-file=.env.payout -e "import('ethers').then(({Wallet,HDNodeWallet})=>{const e=process.env;try{console.log('Hot wallet:',new Wallet(e.PAYOUT_PRIVATE_KEY).address)}catch{console.log('PAYOUT_PRIVATE_KEY: missing or not a valid key')}try{const x=HDNodeWallet.fromPhrase(e.DEPOSIT_MNEMONIC,undefined,\"m/44'/60'/0'\").neuter().extendedKey;console.log('Deposit seed matches DEPOSIT_XPUB:',x===e.DEPOSIT_XPUB?'yes':'NO')}catch{console.log('DEPOSIT_MNEMONIC: missing or not a valid seed')}})"
   ```
   Back up `.env.payout` somewhere offline. Send the hot wallet BNB for gas (about 0.1 BNB to start), and set the
   treasury (the client's own wallet, address only) in the back office. See **The hot wallet, the treasury, and
   sweeping**.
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

- **Do a dry run on BNB Chain testnet** first: see **Testnet dry run** below.

- Run the full flow with a small real deposit, e.g. 26 USDT:
  1. Sign up through an invite link.
  2. Deposit.
  3. Check the deposit is credited.
  4. Buy a membership.
  5. Check the sponsor's commission.
- Back up the database daily. The ledger is the record of what every user is owed.

### Testnet dry run

A second copy of the site on the same server, with its own database, on BNB Chain testnet (`CHAIN_ID=97`) and a
worthless test token, so deposits, memberships, commissions, withdrawals and sweeping can be tried with fake money.
It listens on `127.0.0.1:3001` only, so nobody reaches it from the internet; you open it through an SSH tunnel.
`npm run testnet` (`scripts/testnet.js`) does the chain side and refuses to run unless `CHAIN_ID=97`.

This whole flow (wallets, token, deposits, a 10% commission, an approved withdrawal paid on chain, and four sweeps
with gas sent from the hot wallet) has been run against a local node with chain id 97. It has not yet run on the public
testnet, which is what this is for.

1. **Make the copy**, without the live keys, and an empty database (CyberPanel → Databases → Create Database):
   ```bash
   cd /home/allirun.allicoin.io
   rsync -a --exclude='.env*' app/ app-testnet/
   cd app-testnet
   ```
2. **Write its `.env`** (only these lines; everything else keeps its default):
   ```
   NODE_ENV=development
   PORT=3001
   PUBLIC_URL=http://localhost:3001
   DB_NAME=…            # the new, empty database
   DB_USER=…
   DB_PASSWORD=…
   APP_SECRET=…         # openssl rand -hex 32
   BSC_RPC_URL=…        # a BNB Chain TESTNET RPC that allows eth_getLogs (NodeReal, Ankr, QuickNode, publicnode)
   CHAIN_ID=97
   ```
   No `SMTP_URL`: sign-in codes are written to the log instead of emailed, so test accounts can use any made-up email.
   No `ADMIN_HOST`: the back office is at `/admin/` on the same address.
3. **Make throwaway wallets**: a hot wallet key and deposit seed (into `.env.payout`) and a "tester" wallet that plays a
   member's own wallet (into `.env.tester`), all testnet only:
   ```bash
   npm run testnet -- wallets
   ```
   Put the `DEPOSIT_XPUB=…` line it prints into `.env`.
4. **Get test BNB** for the tester address it printed, from a BNB Chain testnet faucet (0.3 BNB is plenty).
5. **Deploy the test token**, then put the two lines it prints (`USDT_ADDRESS`, `DEPOSIT_START_BLOCK`) into `.env`:
   ```bash
   npm run testnet -- token
   ```
6. **Fill the hot wallet's gas tank**, check everything, and set up the database:
   ```bash
   npm run testnet -- gas 0.1
   npm run testnet -- check
   npm run migrate
   npm run set-initial-treasury -- <the tester address from step 3: it plays the client's watch-only treasury>
   ```
7. **Start it** next to the live processes:
   ```bash
   pm2 start src/server.js --name test-web
   pm2 start src/workers/deposits.js --name test-deposits
   pm2 start src/workers/payouts.js --name test-payouts --node-args="--env-file=.env.payout"
   ```
8. **Open it from your computer** through a tunnel, then browse to `http://localhost:3001` (member site) and
   `http://localhost:3001/admin/` (back office, which shows a TESTNET label):
   ```bash
   ssh -L 3001:127.0.0.1:3001 root@<server>
   ```
   Sign-in codes: `pm2 logs test-web --lines 50 --nostream | grep '"mail"'`. Make your own account superadmin with
   `npm run make-superadmin -- <email>` (sign in once first).
9. **Copy the live settings** into the test back office: Commission Config (membership price and commission levels;
   a new database starts with every level at 0%), then Settings (turn withdrawals on).
10. **Test the referral payout**:
    1. Sign up member A, buy A a membership (deposit first, below). Commissions only go to sponsors with an active
       membership.
    2. Open A's invite link and sign up member B (use a private window).
    3. Deposit for B: copy B's deposit address from the Deposit screen, then
       `npm run testnet -- send <B's deposit address> 30`. The balance updates after a few blocks.
    4. B buys a membership. A's balance goes up by the level-1 commission; check it in the back office too.
    5. A withdraws to any address. Approve it in Withdrawals. The test-payouts worker pays it from the hot wallet; the
       link opens on testnet.bscscan.com.
    6. Within a minute or two, each deposit address is swept: the hot wallet sends it a little BNB for gas, and the
       USDT moves to the hot wallet. System Wallet & Gas lists every sweep and the gas spent.
    7. `npm run testnet -- balances <addresses…>` shows BNB and test USDT for the hot wallet, the tester and any address.
    8. In System Wallet & Gas, **Move to treasury** a few test USDT: they arrive at the tester address.
11. **When done**: `pm2 delete test-web test-deposits test-payouts && pm2 save`. The testnet keys are worthless:
    never send real money to them, and never put them in the live `.env.payout`.

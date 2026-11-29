# ALLI APP: handover guide for the owner

For the person who owns and runs the platform, not for a developer. It says what you have, where it lives, what to
check, and what to do when something goes wrong. Commands are in the README's
[Server commands (SSH cheat sheet)](../README.md#server-commands-ssh-cheat-sheet); what the system must do is in
[`project-spec.md`](project-spec.md); what a developer needs is in [`handoff/live-site.md`](handoff/live-site.md).

_Written 29 Nov 2026 against `main` at the merge of #88. Keep it current the same way as the spec (spec, section 15):
when a procedure changes, change it here in the same pull request._

## 1. What you have

| Part | Where | What it is |
|---|---|---|
| Member site | `https://alliapp.io` (also `allirun.allicoin.io`) | The ALLI app in a browser: sign-up, wallet, runs, team, notices |
| Back office | `https://admin.allicoin.io/admin/` | Staff only. Members, withdrawals, wallets, settings, announcements. It answers on that domain and no other |
| Server | One VPS, run with CyberPanel | MariaDB (the ledger: what every member is owed) and three PM2 processes |
| `allirun-web` | PM2 | The website, the API and the back office |
| `allirun-deposits` | PM2 | Watches BNB Smart Chain and credits deposits; checks every 10 minutes that none was missed |
| `allirun-payouts` | PM2 | Pays withdrawals, sends gas, sweeps deposits, moves funds to your treasury. The only process that holds a spending key |
| Code | GitHub: `NekoBite/ALLIAPP-Current` (server, back office, the built site) and `NekoBite/alli-app` (the app) | Both private. The server folder is `/home/allirun.allicoin.io/app` |

The platform's name is **ALLI APP**. "ALLI RUN" is only the walking feature; technical names (the PM2 processes, the
database, `.env` variables) keep the old names on purpose.

## 2. The two wallets and the money

- **Deposit addresses.** Every member has their own address. USDT or ALLI sent to it is credited to them after 15
  confirmations. The platform holds those addresses' keys through a seed phrase kept only in `.env.payout`.
- **The hot wallet.** A wallet made for the platform (`npm run hot-wallet -- new`). Its key is in `.env.payout`. It pays
  withdrawals and all BNB gas, and members' deposits are swept into it. **Keep only a few days of withdrawals in it.**
- **The treasury.** Your own wallet, **watch-only**: the platform stores only its address and never a key, so it can
  be a hardware wallet. Move what the hot wallet does not need to it with **System Wallet & Gas → Move to treasury**.
  Refill the hot wallet by sending to its address from your own wallet.
- **Members' balances** live in the database, not on the chain: a withdrawal is a request you approve, then the worker
  sends it. Transfers between members are book entries (instant, final, switched off until you turn them on).

## 3. Secrets: what exists and where

Never put any of these in chat, email or git. Values are not written here.

| Secret | Where it is | Why it matters |
|---|---|---|
| Hot wallet private key (`PAYOUT_PRIVATE_KEY`) | `.env.payout` on the server, mode 600 | Controls the hot wallet. **Back the file up offline** |
| Deposit seed phrase (`DEPOSIT_MNEMONIC`) | `.env.payout` | Controls every member's deposit address. Written down offline when generated |
| Deposit xpub (`DEPOSIT_XPUB`) | `.env` | Public: derives addresses, cannot spend |
| Treasury | back office only | An address, no key |
| RPC key (`BSC_RPC_URL`, `BSC_WS_URL`) | `.env` | The NodeReal key. If it leaks, make a new one and put it in both lines |
| Database login (`DB_*`), `APP_SECRET` | `.env` | Changing `APP_SECRET` invalidates sign-in codes in flight |
| Google sign-in (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) | `.env` | From Google Cloud Console |
| Email (`SMTP_URL`) | `.env` | Sign-in codes and notices are sent through it |

After changing `.env`: `pm2 restart <process> --update-env`.

**Accounts to keep track of** (fill in who holds each): the server and its provider; the domains and DNS; NodeReal;
Google Cloud; the email provider; GitHub (both repositories); the Apple and Google Play developer accounts when the
phone apps are released.

## 4. Staff

Staff are members with a role. A **superadmin** can do everything, including staff, the treasury, moving funds and
balance corrections; an **admin** sees only the areas granted to them (**Staff & Roles**). Staff sign in to the back
office with an emailed code or a password. Add or remove staff there, never by editing the database. Every staff action
is in **Admin Logs**. Make the first superadmin on the server with `npm run make-superadmin -- <email>`.

## 5. What to look at, and when

**Every day (five minutes)**
- **Dashboard.** A red **Deposits need attention** card means the watcher is failing or far behind. A line about deposit
  addresses holding more than was credited means the deposit check found something it cannot explain: look the
  transfer up on BscScan and credit it (section 6a).
- **Withdrawals.** Approve or reject what is waiting. Members see your rejection reason.
- **System Wallet & Gas.** The hot wallet's BNB (the page turns red below the alert level), its USDT against the
  approved withdrawals, and the worker's last message. Top it up from your own wallet.
- `pm2 list` on the server: all three processes `online`, few restarts.

**Every week**
- Old accounts: answer requests (the badge shows how many wait).
- The back-up folder (`$HOME/allirun-backups`) has recent files. `scripts/deploy.sh` makes one before every deploy; take
  a daily one as well (cheat sheet, "Database backup") and copy it off the server.
- NodeReal's dashboard: daily compute use under about 300,000 units keeps the free plan enough.
- Move surplus from the hot wallet to the treasury.

## 6. When something goes wrong

**a. A member says a deposit did not arrive.**
1. Look up the transaction on BscScan: the right token (USDT or ALLI, not another), on BNB Smart Chain, sent to the
   **deposit address** shown in the app, not to anything else. Tokens sent elsewhere (for example an old sign-up
   wallet) are not credited and cannot be recovered by the platform.
2. `npm run reconcile-deposits` on the server: it finds and credits any deposit the watcher missed (add `--confirm`).
3. For one transaction: **Dashboard → Credit a missed deposit** (paste the hash), or `npm run credit-deposit -- <hash>`.
4. If many are missing, `pm2 list` and `pm2 logs allirun-deposits --lines 30 --nostream`, and see **d**.

**b. Withdrawals are not being paid.** Approve them first (nothing is sent until approved). Then `pm2 list` for
`allirun-payouts`, and the worker's message on **System Wallet & Gas**: it stops and says so when the hot wallet lacks
USDT or BNB. Withdrawals switch on in **Settings**.

**c. The hot wallet is low on BNB.** Send BNB to its address (`npm run hot-wallet -- address`). Without gas nothing is
paid or swept. The alert threshold is **System Wallet & Gas → BNB alert threshold**.

**d. The deposit watcher is failing.** The error is on the Dashboard and in `pm2 logs allirun-deposits --err`. Usually
the RPC: out of quota, a key that changed, or a provider that refuses `eth_getLogs`. The developer handoff has the test
for a new RPC and the history of providers tried.

**e. A member is locked out or forgot their password.** Five wrong passwords lock **password** sign-in for 15
minutes; the emailed code always works. On the member's page: **Unlock password**, or **Reset password** (they then sign
in with an emailed code and choose a new one). You never see or set their password.

**f. A member has the wrong sponsor.** Member page → **Change sponsor** (preview first, then apply with a reason), or
`npm run set-sponsor`. Their team goes with them; commission already paid stays; later purchases pay the new upline.

**g. The site is down after a deploy.** The deploy script puts the previous code back by itself and names the backup it
made. Look at `pm2 logs allirun-web --err --lines 30 --nostream`. The database is never rolled back.

**h. Deploying.** `scripts/deploy.sh --dry-run` shows what is coming, then `scripts/deploy.sh`. It backs up, pulls,
installs, migrates, restarts what is out of date, and checks the result. Read its WARNING lines. Never `git pull` by
hand, and deploy only what has been merged to `main`. If a change touched `scripts/deploy.sh` itself, run it twice.

## 7. Switches you control

All in the back office (versioned and audited; **Admin Logs** shows who changed what).

| Switch | Where | Effect |
|---|---|---|
| Membership price, days, commission levels, roll-up | Commission Config | What members pay and sponsors earn. Settings refuse commission above the price |
| Withdrawals (USDT, ALLI), minimums, fees, limits, auto-approve | Settings | Off by default; every ALLI withdrawal is reviewed |
| Transfers between members | Settings | **Off** until you decide (legal sign-off first) |
| Star to ALLI swap | Quests & Rewards | Closed until `alliPriceUsdt` is set above 0 and the switch is on |
| Maintenance mode, invite-only sign-up, default sponsor | Settings | Close the site; require an invite; where sign-ups without a link go |
| Old AURA RUN auto-move, free membership days | Settings | What the old-account move does |

## 8. Waiting on you

The spec's section 11 lists the open decisions with their IDs; the ones that need you now:
**commission rates** if not yet set on the live site, **the ALLI price** (so stars can be swapped), **transfers**
(OPEN-8), whether the member from 29 Nov has been credited (OPEN-9), and the questions about stars and run cycles
(OPEN-6). Not built: Garden, Market, quests, NFT shoes, the card, and the phone apps in the stores (waiting on the DUNS
number); see section 10 of the spec.

## 9. Asking for a change

Tell the developer what you want in your own words. It is written into the **change request register** (spec, section
15.3), the requirement it touches is changed first and agreed with you, then built and deployed. Problems and tasks are
logged as GitHub issues in the repository that owns the fix ([`GITHUB-ISSUES.md`](GITHUB-ISSUES.md)).

## 10. First hour for a new person

1. Read this file, then the spec's sections 1 to 3.
2. Get access: the server (SSH), GitHub, the back office (ask a superadmin to add you), the provider accounts in section 3.
3. `pm2 list`, the Dashboard and **System Wallet & Gas**: see what "normal" looks like.
4. Run `scripts/deploy.sh --dry-run` and read what it prints.
5. Run `npm run docs:check` in a checkout of the server repository.

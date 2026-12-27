# ALLI APP: handover guide for the owner

For the person who owns and runs the platform, not for a developer. It says what you have, where it lives, what to
check, and what to do when something goes wrong. Commands are in the README's
[Server commands (SSH cheat sheet)](../README.md#server-commands-ssh-cheat-sheet); what the system must do is in
[`project-spec.md`](project-spec.md); what a developer needs is in [`handoff/live-site.md`](handoff/live-site.md).

_Written 29 Nov 2026; brought up to date on 2 Dec 2026 against `main` at the merge of #95 (the Garden, the grouped back
office and its reports). Keep it current the same way as the spec (spec, section 15): when a procedure changes, change
it here in the same pull request._

## 1. What you have

| Part | Where | What it is |
|---|---|---|
| Member site | `https://alliapp.io` (also `allirun.allicoin.io`) | The ALLI app in a browser: sign-up, wallet, runs, team, notices, and the **Garden** (ALLI staking) |
| Back office | `https://admin.allicoin.io/admin/` | Staff only, in five groups: **RUN**, **Garden**, **Members**, **Finance** and **System**, each with a report page for executives. It answers on that domain and no other |
| Server | One VPS, run with CyberPanel | MariaDB (the ledger: what every member is owed) and three PM2 processes |
| `allirun-web` | PM2 | The website, the API and the back office |
| `allirun-deposits` | PM2 | Watches BNB Smart Chain and credits deposits; checks every 10 minutes that none was missed |
| `allirun-payouts` | PM2 | Pays withdrawals, sends gas, sweeps deposits, moves funds to your treasury. The only process that holds a spending key |
| Code | GitHub: `NekoBite/ALLIAPP-Current` (server, back office, the built site) and `NekoBite/alli-app` (the app) | Both private. The server folder is `/home/allirun.allicoin.io/app` |

PM2 stays in use until the switch to Docker is done. That switch is prepared in [docker.md](docker.md).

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
balance corrections; an **admin** sees only the areas granted to them (**Staff & Roles**). The Garden has its own
permissions so you can split the work: **view** (the Garden pages and report), **give trees** (stake for a member),
**approve** (the second person who approves given trees) and **whitelist**. Changing the Garden's split, prices or fees
needs the commission permission. Staff sign in to the back
office with an emailed code or a password. Add or remove staff there, never by editing the database. Every staff action
is in **Admin Logs**. What failed (the website and both workers) is in **Error Logs**, so check it first when something breaks; only the people in `TECH_OPERATOR_EMAILS` (`.env`) see it when that is set. Problems members report from the app are under **Members, Issue reports**; give staff the `members.reports` permission to answer them. Make the first superadmin on the server with `npm run make-superadmin -- <email>`.

## 5. What to look at, and when

**Every day (five minutes)**
- **Dashboard.** A red **Deposits need attention** card means the watcher is failing or far behind. A line about deposit
  addresses holding more than was credited means the deposit check found something it cannot explain: look the
  transfer up on BscScan and credit it (section 6a).
- **Withdrawals.** Approve or reject what is waiting. Members see your rejection reason.
- **Finance report.** What members could withdraw against what the system holds, in USDT and in ALLI. A red **Short by**
  means the wallets hold less than members are owed: top up before approving the withdrawals. The ALLI figure comes in
  two parts: what can be withdrawn now, and that plus every Garden stake that can be taken out (including the ones
  unlocking later). It counts only the hot wallet, the treasury and deposits not yet swept: ALLI the client holds for
  OTC trees elsewhere is not in it.
- **System Wallet & Gas.** The hot wallet's BNB (the page turns red below the alert level), its USDT against the
  approved withdrawals, and the worker's last message. Top it up from your own wallet.
- **Garden** (once it is on). The **Garden report** for what the pools paid and what is unlocking, and **Garden trees**
  for plantings waiting for a second person's approval.
- `pm2 list` on the server: all three processes `online`, few restarts.

**Every week**
- Old accounts: answer requests (the badge shows how many wait).
- The back-up folder (`$HOME/allirun-backups`) has recent files. `scripts/deploy.sh` makes one before every deploy; take
  a daily one as well (cheat sheet, "Database backup") and copy it off the server.
- NodeReal's dashboard: daily compute use should stay well under 16M units (the paid plan is about 500M a month).
- Move surplus from the hot wallet to the treasury.
- Look at the **RUN report** (revenue, memberships, runs) and **Members**, which now shows each member's shoe tier and the
  ALLI each tier holds (click a column title to sort).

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

## 6A. The Garden (ALLI staking)

Members stake ALLI in trees; every ALLI APP sale pays each pool a share of its price, straight into the stakers'
USDT wallets at that moment. It **ships switched off**, so members see "Garden is almost ready". Pools, trees and the
rules are in the spec, section 4.12.

| Pool | Tree | Who stakes | Share of each 25 USDT sale |
|---|---|---|---|
| 1 | Apple | Your OTC stakers: members on the pool's **whitelist** | 1.00 USDT (4 %) |
| 2 | Orange | The public, but only ALLI RUN members (an active membership) | 1.00 USDT (4 %) |
| 3 | Mango | Investors: given by staff | 1.00 USDT (4 %) |
| 4 | Diamond | The owner: given by staff. Shown as a **dividend report** by default; Garden settings can show it as the **Diamond tree** (plant it, collect diamonds) for demos | 3.00 USDT (12 %) |
| 5 | Cherry | Anyone, paying USDT. **Off** until you give it a share | 0 |

The rest of a sale: referral commission (up to 12.50), **buyback** 5.00 and **team** 1.50. Buyback and team are only
**recorded** (the Garden report totals them); nothing is bought or sent on chain. A tree is 1,000,000 ALLI (a Cherry is
100 USDT); a pool holds 1,000 trees. Garden settings has a dropdown to sell any pool's trees for ALLI or USDT; it affects
new trees only, and a tree bought with USDT comes out as the ALLI its price bought that day. A pool nobody has filled pays only the staked part, and **the rest stays with the
platform**. Stakes are **locked for 3 months**; after that a member takes any number of trees out as ALLI.

**Switching it on, in this order** (back office; every step is audited):
1. **Garden → Whitelist.** Add your OTC stakers to pool 1.
2. **Garden → Garden trees → Give seeds to a member** (a seed is a tree). For each OTC deal: the pool, the member (email or username), the
   number of trees, **the ALLI they get back when they unstake** (blank means 1,000,000 per tree), the OTC reference and
   a reason. **A second staff member approves** it on the same page; the trees count from then. Nothing is taken from the
   member's balance.
3. **Garden → Garden settings.** Check each pool's share, seed size and pool size, buyback, team, the lock, and the
   **collect-all fee** (ALLI a member pays to collect every tree's fruit in one tap; 0 means free). Open the pools.
4. Use the **dry run** on Garden trees ("what would a 25 USDT sale pay?"), then switch **Garden on**.
5. The **Cherry** (USDT tree) stays closed until you set its share and open it.

Switching the Garden **off** stops every payout and new stake, but members can still take their ALLI out after the lock
and pick up fruit they were already paid, so it never traps money. **Fruit** is only a way of showing members what they
were paid: it is already in their wallet, and picking it up moves no money.

Before the first real stakes, answer the open points in the spec (section 11, OPEN-10 to OPEN-14): the starting split, where
the OTC ALLI is held, the Garden commission levels (none are set), the legal review, and the art.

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
| Garden on/off, each pool's switch, share, seed size and currency (ALLI or USDT), pool size, and who may stake | Garden → Garden settings | **Off** until you switch it on (section 6A). Money settings need the commission permission |
| Buyback, team, the lock, the collect-all fee, the Garden referral commission | Garden → Garden settings | Buyback and team are recorded only; the fee is charged in ALLI; the commission has no levels yet |
| Seasonal themes (front page, step counter, Garden, allicoin.io) | System → Seasonal themes | **Automatic** by default: each theme turns on and off by itself on its dates. On a theme's card you can switch it off, change its **From** and **To** dates (Reset brings the calendar's back) and write its **messages**. A message must never promise a reward or a price. Choose **Always: (theme)** with an end date to show one early, longer or on another date; **Off** for the plain page. Preview links show a theme only to you |
| Who is on a pool's whitelist | Garden → Whitelist | Search the member by email or username and pick them from the list (the same search is in "Give seeds to a member"). Only whitelisted members stake in a whitelist-only pool; removing someone leaves their trees |

## 8. Waiting on you

The spec's section 11 lists the open decisions with their IDs; the ones that need you now:
**commission rates** if not yet set on the live site, **the ALLI price** (so stars can be swapped), **transfers**
(OPEN-8), whether the member from 29 Nov has been credited (OPEN-9), and the questions about stars and run cycles
(OPEN-6). **For the Garden:** the starting split, where the OTC ALLI is held, the Garden commission levels, the legal
review and the art (OPEN-10 to OPEN-14). Not built: Market, quests, NFT shoes, the card, the Garden's other activities,
journal and cosmetics, and the phone apps in the stores (waiting on the DUNS number); see section 10 of the spec.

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

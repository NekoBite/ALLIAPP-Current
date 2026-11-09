# ALLI Run app (allirun.allicoin.io)

Backend and web UI for ALLI Run memberships. It covers:

- email sign-in with a 6-digit code
- usernames
- the referral tree
- custodial USDT balances on BNB Chain
- membership purchases with instant multi-generation commission

Admin settings are versioned and audited. The treasury address is protected.

## What works today

| Area | Status |
|---|---|
| Sign up / sign in by emailed code; account created on first sign-in | Done |
| Referral links `/r/<username>`; sponsor fixed at sign-up | Done |
| Usernames: self-chosen, unique ignoring case, set once | Done |
| Per-user deposit address (HD-derived from an xpub; no keys on the server) | Done |
| Deposit watcher: credits USDT transfers once, after confirmations | Done |
| Buy membership from balance; time and run cycles stack | Done |
| Commission paid instantly to N generations, configurable; lapsed members skipped | Done |
| Admin API: prices, commission rates, durations; every change versioned and audited | Done |
| Treasury change: superadmin, 2FA, wallet signature, 24 h delay, email alerts, cancel | Done |
| Member web UI: sign-in, username, balance, deposit, buy, invite link, team, history | Done |
| **Withdrawals** (request → admin approval → payout wallet sends) | **Not built yet** |
| **Sweeper** (moves deposits from user addresses to the treasury) | **Not built yet** |
| **Admin web UI** (the API exists; there are no screens yet) | **Not built yet** |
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
- **Commissions are credited instantly** to the sponsor's balance. No on-chain transfer happens
  per commission. Users move money out with withdrawals.
- **Settings validation refuses** any configuration that would pay out more commission than the
  price.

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
| `GET /stats`, `GET /users?q=` | support+ | Overview, user search |
| `GET/PUT /settings`, `GET /settings/history` | admin+ | Price, days, run cycles, commission levels |
| `POST /2fa/setup`, `POST /2fa/confirm` | admin+ | Authenticator app (required for treasury changes) |
| `GET /treasury` | admin+ | Current and pending treasury |
| `POST /treasury/challenge` → `POST /treasury/change` | superadmin | Request a change (signature + 2FA) |
| `POST /treasury/:id/cancel` | superadmin | Cancel during the waiting period |
| `PUT /users/:id/role`, `GET /audit` | superadmin | Roles, audit log |

Settings shape (`PUT /settings` with `{ "config": …, "note": "…" }`):

```json
{
  "membershipPrice": "25",
  "membershipDays": 30,
  "runCyclesPerMembership": 1,
  "requireActiveMembership": true,
  "commissionLevels": [
    { "type": "percent", "value": "10" },
    { "type": "percent", "value": "5" },
    { "type": "fixed",   "value": "1"  },
    { "type": "fixed",   "value": "0.5" }
  ]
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
4. **Run it with PM2**, as two processes: the web app and the deposit watcher.
   ```bash
   npm i -g pm2
   pm2 start src/server.js --name allirun-web
   pm2 start src/workers/deposits.js --name allirun-deposits
   pm2 save && pm2 startup
   ```
5. **Proxy the site to the app.** In CyberPanel, go to Websites → allirun.allicoin.io →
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
6. **Create the first superadmin and set the treasury** (see Admin above). Then set the
   commission rates.

### Before taking real money

- Run the full flow with a small real deposit, e.g. 26 USDT:
  1. Sign up through an invite link.
  2. Deposit.
  3. Check the deposit is credited.
  4. Buy a membership.
  5. Check the sponsor's commission.
- Back up the database daily. The ledger is the record of what every user is owed.

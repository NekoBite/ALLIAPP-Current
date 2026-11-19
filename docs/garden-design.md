# Garden v2 on the live web app (allirun.allicoin.io) and its server

_Draft, 2026-11-19. Nothing here is built. This is the web-app and server half of the Garden v2 design. The
product design is in **NekoBite/alli-app `docs/garden-staking-design.md`**: the trees, the rain pool,
fruit as payouts, and the play layer. Read it first. This file says how that design lands here, on the
live site and in the back office._

## 1. One design, two surfaces, and the web goes first

- **The owner's rule is "anything in the app is also on the web".** The member site is the app's web
  build, committed under `web/app`. So the Garden screens are designed once, in alli-app, and reach
  members here through `scripts/build-web.sh`.
- **The web is the first surface members will use.** The store apps wait for the DUNS number (mid-December).
  - Phase 1 (Mango for investors) **ships on the web first.**
  - Every Garden screen must work well in a phone browser, not only in the native app.
- **This repo owns everything with money in it:**
  - stakes
  - pools
  - distributions
  - payouts
  - withdrawals
  - the back office
- **alli-app owns the presentation:**
  - the screens and the tree scenes
  - the `allirunGarden` adapter that maps this server's API onto the app's `GardenApi`
- **`/classic` gets no Garden.** It shows one card, "The Garden is in the new app", that links to
  `/garden`. The old page is a fallback, not a second front end.
- **The `/demo/` build gets a full sample orchard** (mock data, tagged DEMO). Investor pitches are what
  `/demo/` is for, and a growing Mango with fruit is the best demo the product will have.

## 2. What the web needs that the app does not

| Concern | App (native) | Web app | Design decision |
|---|---|---|---|
| **Drawing the trees** | Rive or Skia natively | Needs a wasm runtime (Rive's, or CanvasKit for Skia) | The `.wasm` and `.riv` files ship inside `web/app/assets/` (served with `maxAge 7d`) or `_expo/` (immutable). Load the runtime **only when the Garden opens**, so the rest of the site stays light |
| **When the runtime fails** (old phone, wasm blocked) | n/a | Must not show words instead of trees, as `TreeStage.web.tsx` does today | The artist also exports a **still image per growth stage**. Fruit are drawn as small positioned images on top. A reduced but real garden |
| **Harvest notification at 07:00** | Push notification | Push needs an installed PWA on iOS; in practice members will not have it | An **in-app harvest moment** on the first visit after 07:00 ("Your trees fruited overnight"). Plus an **optional daily email digest**, using the existing mailer, off by default |
| **Wide screens** (investors on laptops) | n/a | The layout is phone-first | The scene stays phone-width and centred. The **Statement view** widens into a full table beside it |
| **Statement export** | Share sheet | Browser download | CSV built in the browser from `GET /api/me/garden/payouts` |
| **Motion** | OS setting | `prefers-reduced-motion` | Respect both. Fruit and blossoms still show; the sway and the rain stop |
| **Tapping fruit** | Touch | Touch and mouse | Same hit areas. Hover shows the amount on desktop |

The **Rive-vs-Skia decision** in the product design (section 14) is mostly a **web** decision:
- Skia on the web needs the CanvasKit work, which has never been done.
- Rive brings its own small wasm runtime.

Spike one tree in the **web build served by this server** (`scripts/build-web.sh`, then `npm start`)
before choosing.

## 3. Server: the money layer

### Migrations (the next one is 014)

| File | Adds |
|---|---|
| `014_garden_stakes.sql` | `garden_stakes` and `garden_stake_entries`. Also widens `ledger_entries.kind` with `garden_stake`, `garden_unstake` and `garden_reward`, and `alli_entries.kind` with `garden_reward` and `garden_unstake` |
| `015_garden_pools.sql` | `garden_pool_inflows` (`UNIQUE purchase_id, pool`), `garden_distributions` (`UNIQUE pool, period_start`), `garden_payouts` (`UNIQUE distribution_id, stake_id`), and a reservoir balance per pool |
| `016_garden_play.sql` | The play layer: `garden_activity_plays`, `garden_collectibles`, `garden_cosmetics`, `garden_layout`. No money columns |
| `017_garden_settings.sql` | A new `config_versions` row built with `JSON_SET`, holding the garden keys below. Everything off by default |

The columns are sketched in the product design, section 12. Amounts are DECIMAL base units read as
bigint (`src/lib/money.js`), as everywhere else.

### Settings (`src/services/settings.js`)

Each key below needs both a `SETTING_DEFAULTS` entry **and** a line in `validateSettings`. A key missing
from `validateSettings` is silently dropped on the next back-office save.

```js
gardenEnabled: false,              // the member Garden; off = "Coming soon" stays
gardenRatio: '0',                  // % of Run revenue that becomes rain
gardenRevenueBase: 'net',          // 'gross' | 'net' (after referral commission): owner to decide
gardenSplit: { mango: 60, cherry: 40 },
gardenPools: {
  mango:  { active: false, payIn: 'ALLI', yieldCapPct: '0' },   // 0 = no cap
  cherry: { active: false, payIn: 'USDT', yieldCapPct: '0', selfServe: false,
            minStake: '10', lockDays: [30, 90, 180] },
},
gardenEarlyWithdrawal: 'never',    // 'never' | 'penalty' (penalty % goes to the pool)
gardenCooldownDays: 0,
gardenPlantApproval: true,         // maker-checker for staff-planted Mango
```

- `validateSettings` must also extend the existing guard: **commission levels plus the garden share
  must never exceed the price** of a membership or an extra-run purchase.
- `gardenRatio` and `gardenSplit` move money, so they belong in `COMMISSION_KEYS` (permission
  `commission.edit`).

### Services

- **`src/services/garden.js`:** stakes.
  - Functions: `plantForMember`, `approvePlant` / `rejectPlant`, `stakeCherry`, `requestWithdraw`,
    `completeWithdraw`, and `gardenView` (what `GET /api/me/garden` returns).
  - Every change locks the member's row, writes the stake and its history row, and moves money
    (`ledger.post` for USDT, `alli_entries` for ALLI) **in one transaction.**
- **`src/services/gardenPool.js`:**
  - **`addInflow(tx, purchase, settings)`** is called from `purchase.js` **inside the purchase's own
    transaction.** The rain is booked together with the purchase, or not at all.
  - **`distribute(pool, periodStart)`** is idempotent through its unique key:
    - it weighs active stakes by amount × hours
    - it applies the cap and the reservoir
    - it writes one distribution, N payouts and N ledger or `alli_entries` rows
    - it checks `paid + to_reservoir = inflow + from_reservoir` before committing
- **`src/workers/garden.js`** (`npm run worker:garden`) is a separate process, like the deposit and
  payout workers.
  - At 00:00 UTC (07:00 Bangkok) it distributes yesterday for each active pool.
  - On start it **catches up** any missed day, oldest first.
  - Because of the unique keys, running it twice pays nobody twice.
  - Distributing pays **custodial balances only.** Nothing is sent on-chain, so this worker holds no
    keys.

### Member API (`src/routes/me.js`)

| Route | Purpose | Notes |
|---|---|---|
| `GET /api/me/garden` | Trees, plaques, the last 14 fruit per tree, basket totals, the rain indicator, layout | Read-only; one call draws the whole Garden |
| `GET /api/me/garden/payouts?cursor=` | The Statement view and the CSV | Paginated |
| `POST /api/me/garden/cherry` | Plant a Cherry `{ amount, lockDays }` | `Idempotency-Key` required; `perMember(10)` |
| `POST /api/me/garden/stakes/:id/withdraw` | Withdraw a stake | `Idempotency-Key`; refused before the lock ends unless the settings allow it |
| `POST /api/me/garden/activities/:id` | `{ result: 'win' \| 'lose' }` only | Play layer; one row per play; daily caps on the server |
| `GET /api/me/garden/journal`, `PUT /api/me/garden/layout` | Collectibles, placing cosmetics | Play layer |

### Staff API (`src/routes/admin.js`) and the back office

- **Routes:**
  - `POST /api/admin/garden/plant`, then `POST /api/admin/garden/plant/:id/approve | reject`
    - Planting takes `{ userId, amount, lockUntil, otcRef, reason, note? }`.
    - It is audited as `garden.plant`, `garden.approve` and `garden.reject`.
    - The approver must not be the staff member who planted.
  - `GET /api/admin/garden/stakes`, `GET /api/admin/garden/pools`, and
    `POST /api/admin/garden/distribute/dry-run` (shows what tomorrow would pay right now).
- **Permissions:**
  - `garden.view`
  - `garden.plant`
  - `garden.approve`
  - Garden settings use `commission.edit`.
- **`public/admin/index.html`:** a **Garden** entry in `PAGES` (group Operations), with four tabs:
  - **Stakes:** search and filter; one row per tree, with its OTC reference.
  - **Approvals:** plantings waiting for a second staff member.
  - **Pools:** today's rain, the reservoir, the last 30 distributions and the dry run.
  - **Settings:** a card per section with its own Save, like `pageQuests`.
- **Member detail** gains a Garden card: their stakes, payouts and withdrawals.
- **Dashboard:** revenue stays as it is. Add a **"Garden rain allocated"** line, so the staff see the
  share of Run revenue that went to stakers.

### Tests (`test/garden.test.js`, `test/gardenPool.test.js`)

- **Planting:**
  - Staff planting needs a different approver.
  - A repeated idempotency key plants once.
  - A Cherry stake debits the ledger, and "ledger matches balances" still holds.
- **Rain:**
  - Booked in the purchase's transaction: a failed purchase books no rain.
  - Never more than the price, together with commission.
- **Distribution:**
  - The pro-rata maths, with hours weighting.
  - The cap and the reservoir conservation check.
  - Running twice pays once, and catch-up after missed days works.
  - A day with no rain makes no fruit and no error.
- **Withdrawal:**
  - Refused before the lock ends.
  - The principal returns exactly.
  - A withdrawn stake gets no fruit.
- **Races** (5–10 parallel requests, as in `test/runs.test.js`): planting a Cherry, withdrawing, and
  distributing while a member withdraws.
- **The play layer never changes a balance:** run every activity route and compare every money table
  before and after.
- **Web assets:** the existing test that every asset the app references is committed also covers the
  `.wasm` and `.riv` files.

## 4. alli-app side (for reference; built there)

- A **v2 `GardenApi`** that matches the routes above, with a `mock` for `/demo/`, and an
  `allirunGarden` adapter in `src/services/api/allirun.ts`, modelled on `allirunRun`.
- **The `comingSoon` covers come off one screen at a time,** and only once the adapter for that screen
  is real.
  - The Garden tab and the tree page come first, in read-only form, for Phase 1.
  - The Cherry planting screen is uncovered only when `selfServe` is on.
- The old seed shop, care meters and minigame-reward screens are retired or re-purposed, as in the
  product design, section 2.

## 5. Order of work and deploys

1. **The owner answers the open questions** (product design, section 15). Ratio, revenue base, Mango
   fruit currency and "instant" all change the tables above.
2. **Run the web rendering spike** (section 2). It is independent of those answers.
3. **This repo:** migrations 014–015 and 017, then the services, the worker, the routes, the back-office
   Garden page and the tests. Phase 1 = Mango only, with `gardenEnabled` off until the client has
   planted the first trees.
4. **alli-app:** the adapter and the screens. Commit and push, then `scripts/build-web.sh ../alli-app`
   here, then commit `web/`.
5. **The owner deploys from `main`** (a draft PR is not deployed). The garden worker must be added in
   three places:
   - PM2 on the server, next to `allirun-payouts`
   - `scripts/deploy.sh`'s `--workers` restart
   - the change-detection line that suggests `--workers`, which should also match `services/garden*.js`
6. **Staff plant the first Mangos.** A second staff member approves them. Check the dry run. Then switch
   `gardenEnabled` on.
7. **Phase 2:** migration 016 (the play layer), the activities and Cherry self-serve.

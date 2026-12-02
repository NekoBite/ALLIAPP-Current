# Garden v2 on the live web app (allirun.allicoin.io) and its server

_2026-11-20, updated with the owner's third and fourth rounds of answers. **The server side is built (1 Dec 2026):** migration 027, `src/services/gardenPool.js` and `garden.js`, the routes below, and the back-office Garden page. The member screens (alli-app) and the dashboard and member-detail lines are not. This is the web-app and server half of the Garden v2 design.
The product design is in **NekoBite/alli-app `docs/garden-staking-design.md`**: the trees, rain at every
Run sale, hidden fruit that members pick, selling a tree back, and the play layer. Read it first,
including the owner's decisions in its section 15. This file says how that design lands here, on the
live site and in the back office._

## 0. Five pools (owner and client, 2 Dec 2026): what is built now

**This section supersedes the money model in section 3** (rain shared by tree value, hidden fruit picked to be paid,
Mango and Cherry pools, a 6-month lock). The web and back-office notes elsewhere still hold. The client's numbers are in
the Google Sheet "ALLI Garden Staking Model" (Split and Pools tabs).

**Every sale is split by percentage of its price.** At a 25 USD membership:

| Bucket | % | USD | Tree |
|---|---|---|---|
| Pool 1: the client's OTC stakers (whitelist only) | 4 | 1.00 | Apple |
| Pool 2: public, ALLI RUN members only (ALLI bought on an exchange) | 4 | 1.00 | Orange |
| Pool 3: investors (OTC, staff-planted) | 4 | 1.00 | Mango |
| Pool 4: owner (staff-planted) | 12 | 3.00 | Pineapple |
| Pool 5: USDT tree (switch, off at launch) | 0 | 0.00 | Cherry |
| Referral commission (at most) | 50 | 12.50 | the existing levels |
| Buyback | 20 | 5.00 | recorded |
| Team (app development + marketing) | 6 | 1.50 | recorded |

- **A pool is shared by seed.** A seed is 1,000,000 ALLI (pool 5: 100 USDT); a pool holds 1,000 seeds (1,000,000,000
  ALLI). A staker's share is their seeds ÷ 1,000: 10,000,000 ALLI is 1 % of the pool, so 0.01 USD of each 1.00 USD.
- **The part nobody has staked stays with the platform** (`kept_total`).
- **Paid straight into the USDT wallet at every sale**, in the sale's transaction (`payStakers` in
  `src/services/gardenPool.js`), with a `garden_reward` ledger row per staker. Set-based SQL: a few statements per pool
  whatever the number of stakers. The pools never take more than the sale has left after the commission it paid.
- **The owner's pool has no tree.** It is a plain dividend: paid into the wallet at every sale like the others, but with
  no fruit, no pick-up and no "fruit is ready" notice. The app shows it as a dividend dashboard instead
  (`GET /api/me/garden/dividends?pool=owner`: seeds and share, what one membership pays, totals for today, 7 and 30 days
  and all time, a day-by-day series and the latest payments). Each staker's ledger row points at its inflow
  (`ref_type = 'garden_inflow'`), which is what lets any pool be reported this way.
- **A member can hold many trees, of one kind or several** (each staking or each tree given is its own stake, with its
  own lock). A tree is 1,000,000 ALLI.
- **Trees given for an OTC deal** can carry the ALLI amount the admin agreed (`alliAmount` when giving them): that is what
  the member takes out when they unstake, all or in part, whatever the seeds are worth.
- **Collect all.** One tap picks up the fruit of every tree. When that is more than one tree it costs
  `gardenCollectAllFeeAlli` ALLI (0 at launch), from the in-app ALLI balance (`alli_entries` kind `garden_collect_fee`,
  migration 030). Picking up one tree at a time is always free.
- **Picking up the fruit** moves no money: the app shows the shares already paid since the last pick-up, in a popup.
  The member is notified once ("Your fruit is ready") when fruit appears on a bare tree.
- **Who stakes where (owner, 2 Dec 2026):** pool 1 is for the client's OTC stakers: only members on its **whitelist**
  stake there themselves. Pool 2 is public, but a member needs an **active ALLI RUN membership** to stake. Both stake
  ALLI from the in-app balance. Investors and owner are given by staff only; the USDT tree (off at launch) is open to
  anyone. Each rule is a per-pool setting (`memberStaking`, `whitelistOnly`, `requireMembership`), so staff can put a
  whitelist on any pool. Taking a member off a whitelist leaves the seeds they hold.
- **Staff give seeds ("give a tree") in any pool**, whitelisted or not: nothing is taken from the member's balance, a
  second staff member approves, and the seeds count from approval. A USDT-tree seed given this way holds the ALLI its
  USDT price buys that day. Whitelists: `garden_whitelist` (migration 029), managed on the Garden trees page under
  `garden.whitelist`.
- **Locked for 3 months** (`gardenLockMonths`). After that a staker takes out any number of seeds: the ALLI comes back to
  the in-app balance, the share falls with it, and the room opens for anyone else. A full pool refuses new seeds.
- **Buyback and team** are recorded per sale in `garden_allocations` and reported on the Garden trees page. Nothing is sent
  on-chain.
- **Lock order** (`lockPools`): pool rows, then member rows, then balances. A sale locks every pool and every staker's
  row before its buyer, so crediting stakers never waits on a staker waiting on the sale.
- **Migration 028** reshapes 027's tables: a Mango becomes an investors' stake and a Cherry a USDT-tree stake, one seed
  per tree. Earlier inflows and picks are cleared (the Garden was off, so none moved money).
- **Routes:** `GET /api/me/garden` (the portfolio: every pool, the member's seeds and share, what one membership pays
  them), `POST /api/me/garden/stake` `{ pool, seeds }`, `POST /api/me/garden/usdt` `{ seeds }`,
  `POST /api/me/garden/stakes/:id/unstake` `{ seeds? }` (all with an Idempotency-Key), `POST /api/me/garden/pick-up`
  `{ stakeId? }`, `GET /api/me/garden/picks`. Staff: `POST /api/admin/garden/plant` `{ pool, member, seeds, ... }`, approve,
  reject, trees, pools (with buyback and team totals), dry run.

## 1. One design, two surfaces, and the web goes first

- **The owner's rule is "anything in the app is also on the web".** The member site is the app's web
  build, committed under `web/app`. So the Garden screens are designed once, in alli-app, and reach
  members here through `scripts/build-web.sh`.
- **The web is the first surface members will use.** The store apps wait for the DUNS number
  (mid-December).
  - The launch (Mango for investors, self-serve Cherry) **ships on the web first.**
  - Every Garden screen must work well in a phone browser, not only in the native app.
- **This repo owns everything with money in it:**
  - trees (stakes)
  - pools
  - rain booked at each Run sale
  - picks
  - sell-backs
  - the back office
- **alli-app owns the presentation:**
  - the screens and the tree scenes
  - the `allirunGarden` adapter that maps this server's API onto the app's `GardenApi`
- **`/classic` gets no Garden.** It shows one card, "The Garden is in the new app", that links to
  `/garden`. The old page is a fallback, not a second front end.
- **The `/demo/` build gets a full sample orchard** (mock data, tagged DEMO). Investor pitches are what
  `/demo/` is for, and a growing Mango with fruit to pick is the best demo the product will have.

## 2. What the web needs that the app does not

| Concern | App (native) | Web app | Design decision |
|---|---|---|---|
| **Drawing the trees** | Skia (or Rive) natively | Needs a wasm runtime (CanvasKit for Skia, or Rive's own) | The `.wasm` file ships inside the committed web build and is served by this server. Load it **only when the Garden opens**, so the rest of the site stays light. _The spike proves this first._ |
| **When the runtime fails** (old phone, wasm blocked) | n/a | Must not show words instead of trees, as `TreeStage.web.tsx` does today | The artist also exports a **still image per growth stage**. Fruit are drawn as small positioned images on top, and picking still works. A reduced but real garden |
| **"Your trees fruited"** | Push notification | Push needs an installed PWA on iOS; in practice members will not have it | An **in-app moment** on the next visit ("Your trees have 12 ripe fruit"). Plus an **optional daily email digest**, using the existing mailer, off by default |
| **Wide screens** (investors on laptops) | n/a | The layout is phone-first | The scene stays phone-width and centred. The **Statement view** widens into a full table beside it |
| **Statement export** | Share sheet | Browser download | CSV built in the browser from `GET /api/me/garden/picks` |
| **Motion** | OS setting | `prefers-reduced-motion` | Respect both. Fruit and blossoms still show; the sway and the rain stop |
| **Picking** | Touch | Touch and mouse | Same hit areas on fruit. A double-click on a fruit can't pick twice, thanks to the idempotency key |

### Web tree spike: results (19 Nov 2026)

The existing procedural Skia tree now draws on the web build (alli-app, `src/features/garden/scene/`).
It was checked in a phone-sized Chromium against a local `scripts/build-web.sh` export served by this
server's own `src/app.js`.

| Check | Result |
|---|---|
| The tree scene draws, animates, and the pager swipes to the next tree (touch) | ✅ `/demo/garden`, scene on screen 1.4 s after opening the tab (local network) |
| Tapping a sparkle collects it, by touch and by mouse | ✅ after a fix: react-native-web gives `onPress` no `locationX`, so taps were measured as missing everything (`scene/tapPoint.ts`) |
| CanvasKit is served with no server change | ✅ Metro bundles the wasm as a hashed asset under `assets/node_modules/canvaskit-wasm/…`, served by the existing `/assets/` and `/demo/` routes as `application/wasm` |
| Skia stays out of the main bundle | ✅ the scene is a separate 452 KB chunk, loaded only when the Garden opens |
| A browser that cannot load CanvasKit | ✅ falls back to the scene in words; nothing crashes |
| The live build, behind "Coming soon" | ✅ draws only an empty sky and **downloads no wasm** (`useInPreview()`), so members are not charged 8 MB for a blurred preview |
| **Slow phone network** (4 Mbit/s, 60 ms) | ⚠️ **18 s** before the tree appears |

**The cost is the download.** CanvasKit is 8.1 MB, and this server sends it uncompressed.

| Runtime | Raw | gzip | Time at 4 Mbit/s |
|---|---|---|---|
| CanvasKit (Skia), as served today | 8.1 MB | n/a | ~18 s (measured) |
| CanvasKit, if served gzipped | 8.1 MB | 3.2 MB | ~7 s (estimated) |
| Rive `canvas-lite` 2.51 (for comparison) | 0.9 MB | 0.37 MB | ~1 s (estimated) |

What follows from it:
1. **Cheap fix, whichever runtime:** serve the wasm compressed.
   - `build-web.sh` writes a `.br`/`.gz` next to each `.wasm`.
   - The `/assets/` static routes turn on `preCompressed: true`.
   - Or the reverse proxy in front of the site compresses `application/wasm`, if there is one.
2. **Cache it once.** The file name carries a content hash, so `/assets/` could cache it as
   `immutable` instead of for 7 days. A returning member then pays nothing.
3. **Rive is about 9× smaller.** That is a strong argument for it as the long-term runtime, now that
   the web is where members meet the Garden first. Skia remains a working fallback and placeholder
   today.

## 3. Server: the money layer

> **Superseded by section 0** (2 Dec 2026): the rain accumulator, hidden fruit paid on pick, the Mango and Cherry pools and
> the six-month lock below are the earlier design. What is built pays stakers straight into their wallets at each sale.
> The routes, tests and back-office notes further down are mostly still right in shape; where they disagree, section 0 wins.

### How "instant" and "hidden until picked" work together

1. **At each Run sale:**
   - The purchase transaction already pays referral commission.
   - It then works out the **profit**: price − commission actually paid.
   - It books the **rain**: profit × the garden share, split between the pools.
   - For each pool, it adds `rain ÷ total value` to the pool's running number (`acc_per_unit`) and
     writes one `garden_inflows` row. The pool's total value is the sum of what every live tree in it
     cost, in USDT.
   - That is one pool row per pool per sale, no matter how many trees there are.
2. **A grove's unpicked amount** is `value × (acc_per_unit now − acc at its last pick)`, where a grove
   is one planting of N trees and `value` is what it cost (N × the tree price then). The server works
   it out on read. Nothing is written per tree when rain falls.
3. **Fruit** are worked out from that grove's inflows since its last pick, one per sale or grouped per
   hour, for display only. **There is no minimum and no other condition**: whatever rain has reached a
   grove can be picked. The API returns **fruit counts only, never unpicked amounts**.
4. **A pick:**
   - locks the member, then the pool (always in that order)
   - takes the oldest ripe fruit (or bunch)
   - credits it with `ledger.post` (kind `garden_reward`)
   - moves the tree's "last picked" point forward
   - returns the amount to reveal
5. **A sell-back** (only after `lock_until`), in one transaction:
   - picks every fruit, ripe and green
   - pays **ALLI** to `users.alli_balance`, with an `alli_entries` row:
     - **both trees:** `alli_returned_on_sale`, the number fixed at planting.
       - Mango: the ALLI it holds (1,000,000 per tree at the starting price).
       - Cherry: the USDT paid ÷ `alliPriceUsdt` on planting day.
     - Today's ALLI price plays no part.
   - lowers the pool's total value

### Migrations (the next one is 021: 018 became ALLI withdrawals and 019 the native app's sign-in codes on 2026-11-22, 020 the unverified same-email setting on 2026-11-23; renumber the plan below)

> **014 is taken** by old AURA RUN accounts and the default sponsor (`014_legacy_accounts.sql`). Number the files
> below 018–020 (015 is sweeps, 016 the hot wallet, 017 notifications). 014 also widened `ledger_entries.kind` and `alli_entries.kind` with `legacy_import`: keep it in the
> ENUM lists when Garden widens them again, or MariaDB refuses the ALTER (rows already use it).

| File | Adds |
|---|---|
| `014_garden.sql` | `garden_pools`, `garden_stakes`, `garden_stake_entries`, `garden_inflows` (`UNIQUE purchase_id, pool`), `garden_picks`, `garden_sales`. Also widens `ledger_entries.kind` with `garden_plant` (Cherry purchase) and `garden_reward` (picks), and `alli_entries.kind` with `garden_sellback`. Sell-backs pay ALLI only |
| `015_garden_settings.sql` | A new `config_versions` row built with `JSON_SET`, holding the garden keys below. Everything off and 0 by default |
| `016_garden_play.sql` | The play layer: `garden_activity_plays` **at launch** (Morning dew grows seeds); `garden_collectibles`, `garden_cosmetics` and `garden_layout` in Phase 2. No money columns |

- **Amounts** are DECIMAL base units read as bigint (`src/lib/money.js`), as everywhere else.
- **`acc_per_unit` needs extra precision**, so that tiny rain on a large pool is not rounded to zero.
  Store it scaled by 10^36 (`DECIMAL(65,0)`), and floor every tree's share.
- **Rounding:** what the floors leave behind stays as **dust** in the pool. The conservation test
  counts the dust.

### Settings (`src/services/settings.js`)

Each key below needs both a `SETTING_DEFAULTS` entry **and** a line in `validateSettings`. A key missing
from `validateSettings` is silently dropped on the next back-office save.

```js
gardenEnabled: false,              // the member Garden; off = "Coming soon" stays
gardenShare: '0',                  // % of Run profit (price − commission paid) that becomes rain; 0–100
gardenSplit: { mango: 60, cherry: 40 }, // starting values: to ask the client
gardenTreePrices: { mango: '1000000', cherry: '100' }, // per tree: Mango in ALLI, Cherry in USDT (owner, 30 Nov)
gardenLockMonths: 6,               // lock for new plantings, both trees; staff may give an OTC Mango its own date
gardenPools: {
  mango:  { active: false },
  cherry: { active: false, maxTreesPerMember: 0 },  // 0 = no maximum
},                                 // a yield cap is undecided: launch without one
gardenPlantApproval: true,         // maker-checker for staff-planted Mango
// Garden referral commission: its own program, separate from Run's commissionLevels and the Card.
gardenCommission: {
  levels: [],                      // [{ type: 'percent' | 'fixed', value }], up to 20 generations; fixed = per tree
  requireActiveMembership: true,   // who qualifies; to confirm with the owner
  onStaffPlantings: false,         // do OTC Mangos pay it? to confirm
},
```

- `gardenShare` is a percentage of profit, so it can never push a sale's payouts above its price.
  Validation only needs 0–100, and the split must add up to 100.
- `gardenShare`, `gardenSplit` and `gardenTreePrices` move money, so they belong in `COMMISSION_KEYS`
  (permission `commission.edit`). The owner wants the payout ratio adjustable by staff at any time.
- **A price change affects new trees only.** Every grove stores its own price, value, the ALLI it holds
  and the ALLI price at planting.
- **Every planting needs `alliPriceUsdt` above 0** (the existing swap setting), because it fixes the
  ALLI the grove returns. A sell-back never reads today's price.
- **`gardenCommission` follows `validateSettings`' rules for Run's `commissionLevels`:**
  - at most 20 levels
  - percent levels add up to at most 100
  - fixed levels never more than a tree's price
  - The edit permission is `commission.edit`.

### Services

- **`src/services/gardenPool.js`:**
  - `addRain(tx, purchase, commissionPaid, settings)` is called from `purchase.js` **inside the
    purchase's transaction**, after the commission:
    - It locks the pool rows, raises `acc_per_unit`, and writes the inflows.
    - With no trees in a pool, it books nothing for that pool: the rain stays with the platform (the
      owner's decision).
  - `treeView(stake, pool)` returns the fruit count, the bunches, and whether the grove is still a seed. The unpicked
    amount is computed for internal use only.
- **`src/services/garden.js`:**
  - `plantForMember` and `approvePlant` / `rejectPlant` (Mango)
  - `plantCherries`, in one transaction:
    - N trees × the Cherry price, debited through `ledger.post`
    - the grove, with the ALLI it returns fixed at today's price
    - the pool's total value raised
    - **the Garden commission paid up the sponsor chain**, in `purchase.js`'s pattern: lapsed sponsors
      skipped, no roll-up, each row recording its rule and settings version
  - `growSeeds(userId)` is called when a member completes their first daily activity. It sets
    `grown_at` on their seeds. Display only: it never touches money.
  - `pick` (one fruit or bunch) and `pickAll`
  - `sellBack` (pays ALLI, as above)
  - `gardenView` (what `GET /api/me/garden` returns)
- **No worker is needed.** Rain is shared at the sale and fruit is worked out on read. Nothing runs at
  midnight, and `deploy.sh` needs no new process.
  - The only exception: if the owner turns a yield cap on, the reservoir has to be released on quiet
    days. That is a small daily job, built only if the cap is wanted.

### Member API (`src/routes/me.js`)

| Route | Purpose | Notes |
|---|---|---|
| `GET /api/me/garden` | Groves (seed or tree), plaques, fruit counts and bunches, lock dates, the ALLI each returns, the rain indicator, layout | **No unpicked amounts** |
| `POST /api/me/garden/trees/:id/pick` | Pick the oldest ripe fruit or bunch; returns the amount revealed and the new balance | `Idempotency-Key` required; `perMember(60)`, because picking is tap-heavy |
| `POST /api/me/garden/pick-all` | Pick every ripe fruit on every tree | `Idempotency-Key`; `perMember(10)` |
| `GET /api/me/garden/picks?cursor=` | The Statement view and the CSV | Paginated |
| `POST /api/me/garden/cherry` | Plant Cherries `{ trees }`, locked for `gardenLockMonths` | `Idempotency-Key`; `perMember(10)`; needs `gardenPools.cherry.active` |
| `POST /api/me/garden/trees/:id/sell` | Sell a grove back after its lock; returns the ALLI paid | `Idempotency-Key`; `409` before `lock_until` |
| `POST /api/me/garden/activities/morning-dew` | The one daily activity at launch; the first completion grows the member's seeds | `perMember(30)`; once per tree per day counts |
| `POST /api/me/garden/activities/:id`, `GET …/journal`, `PUT …/layout` | The rest of the play layer (Phase 2) | `{ result: 'win' \| 'lose' }` only, as today |

### Staff API (`src/routes/admin.js`) and the back office

- **Routes:**
  - `POST /api/admin/garden/plant`, then `POST /api/admin/garden/plant/:id/approve | reject`
    - Planting takes `{ userId, trees, lockUntil, otcRef, reason, note? }`. The ALLI held is worked out
      from the Mango price (1,000,000 ALLI per tree) when it is **approved**. Its USDT value, which sets
      its weight in the pool, is that ALLI × `alliPriceUsdt` on the same day. Both are shown on both screens.
    - It is audited as `garden.plant`, `garden.approve` and `garden.reject`.
    - The approver must not be the staff member who planted.
  - `GET /api/admin/garden/trees`
  - `GET /api/admin/garden/pools`: total value and tree count, `acc_per_unit`, today's rain, **unpicked owed**, dust and
    reservoir
  - `POST /api/admin/garden/dry-run`: what a sale of a given price would add right now
- **Permissions:**
  - `garden.view`
  - `garden.plant`
  - `garden.approve`
  - Garden settings use `commission.edit`.
- **`public/admin/index.html`:** a **Garden** entry in `PAGES` (group Operations), with four tabs:
  - **Trees:** search and filter, the OTC reference, lock dates, and status.
  - **Approvals:** plantings waiting for a second staff member.
  - **Pools:** the numbers above, plus the last 50 inflows linked to their purchases.
  - **Settings:** a card per section with its own Save, like `pageQuests`.
- **Member detail** gains a Garden card: their trees, picks, the unpicked total (shown to staff only)
  and sell-backs.
- **Dashboard:** revenue stays as it is. Add two lines:
  - **"Garden rain"**, the share of Run profit given to tree owners
  - **"Unpicked fruit owed"**

### Tests (`test/garden.test.js`, `test/gardenPool.test.js`)

- **Rain:**
  - Booked in the purchase's transaction: a failed purchase books no rain.
  - Profit = price − commission actually paid; a lapsed sponsor's skipped share counts as profit.
  - A share of 0 books nothing. A pool with no trees books nothing.
- **Sharing:**
  - Groves of 1 and 3 trees (at the same price) receive 25% and 75% of a sale. After a price change, a
    tree bought at 200 USDT earns twice what a 100 USDT tree earns. A Mango's weight is its ALLI price
    × `alliPriceUsdt` on planting day (50,000 USDT at 0.05), so one Mango weighs as 500 Cherries in a
    shared pool, which is why the two pools stay separate.
  - A tree planted after a sale gets nothing from it.
  - A tree sold back before a sale gets nothing from it.
- **Fruit:**
  - Every sale adds to every grove in the pool, seeds included. There is no minimum.
  - Growing seeds (the first Morning dew) changes no money table.
  - `GET /api/me/garden` contains no unpicked amount (assert on the JSON).
- **Picks:**
  - The amount equals the sales it took.
  - A repeated idempotency key credits once.
  - Picking with nothing ripe returns `409` and moves no money.
  - Picking order does not change the total.
- **Sell-back:**
  - Refused before the lock ends.
  - Picks every fruit and stops further rain.
  - Both trees return exactly the ALLI fixed at planting, even after `alliPriceUsdt` has changed.
- **Garden commission:**
  - Paid in the planting's transaction, to the configured depth.
  - Lapsed sponsors are skipped.
  - Validation refuses levels above the price.
  - It uses its own settings: Run's levels never apply, and Garden's never apply to Run.
- **Conservation** for every pool: `rain booked = picked + unpicked owed + dust`. "Ledger matches
  balances" still holds.
- **Races** (5–10 parallel requests, as in `test/runs.test.js`):
  - picking the same tree
  - picking while a membership sale books rain
  - selling while picking
  - two Cherry plantings (commission paid once each)
- **The play layer never changes a balance** (Phase 2): run every activity route and compare every
  money table before and after.
- **Web assets:** the existing test that every asset the app references is committed also covers the
  `.wasm` file.

## 4. alli-app side (for reference; built there)

- A **v2 `GardenApi`** that matches the routes above, with a `mock` for `/demo/`, and an
  `allirunGarden` adapter in `src/services/api/allirun.ts`, modelled on `allirunRun`.
- **The `comingSoon` covers come off one screen at a time,** and only once the adapter for that screen
  is real.
- The old seed shop, care meters and minigame-reward screens are retired or re-purposed, as in the
  product design, section 2.

## 5. Order of work and deploys

1. **The web tree spike** (section 2). Done, and merged in alli-app.
2. **The remaining questions** (product design, section 15). The owner settled sell-back, prices, locks,
   fruit and commission on 19–20 Nov. Still needed:
   - the starting payout ratio, from the client
   - the Garden commission details: OTC Mangos, currency, who qualifies, and which team tree
3. **This repo:** migrations 014–016, `gardenPool.js` wired into `purchase.js`, `garden.js`, the routes,
   the back-office Garden page and the tests. Keep `gardenEnabled` off.
4. **alli-app:** the adapter and the screens. Commit and push, then `scripts/build-web.sh ../alli-app`
   here, then commit `web/`.
5. **The owner deploys from `main`** (a draft PR is not deployed).
6. **Turn it on in order:**
   1. Staff plant the first Mangos, and a second staff member approves them.
   2. Set the share and the split, and check the dry run.
   3. Switch `gardenEnabled` on, then the Cherry pool.
7. **Phase 2:** the rest of the play layer: activities, Journal, cosmetics.

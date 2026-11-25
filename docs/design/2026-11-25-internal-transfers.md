# Member-to-member transfers — design

Status: implemented on `feat/internal-transfers` (backend) and `feat/member-transfers-and-rename` (app).
Date: 2026-11-25. Owner request: let a member send USDT and in-app ALLI to another member's deposit address;
the current design refuses any in-platform deposit address.

## 1. Problem

`requestWithdrawal` refuses every address that belongs to one of our own members:

```js
// Sending to one of our own deposit addresses would just be re-credited as a deposit.
const [[own]] = await conn.query('SELECT id FROM users WHERE deposit_address = ?', [to]);
if (own) throw new ValidationError('That is an ALLI APP deposit address. Withdraw to your own external wallet.');
```

That rule protects the system from double-crediting an on-chain round trip, but it also makes the obvious thing
impossible: paying another member. The product answer is not to weaken the withdrawal rule; it is to add the
primitive the members actually want — an in-platform transfer.

## 2. Decision

An **instant, final, internal transfer**: the sender's balance is debited and the recipient's credited in one
database transaction. No chain transaction, no fee, no staff review, no reversal.

Alternatives considered:

- **On-chain withdrawal to the member's deposit address** — reuses the audited payout path, but costs gas twice
  (payout + sweep), waits for confirmations, depends on the deposit watcher, and pays the withdrawal fee for what is
  a book move. Rejected as the primary mechanism.
- **Both** — a larger policy surface (two histories, two fee models) for no member benefit yet. Rejected for now.

## 3. Data model (migration `025_transfers.sql`)

`transfers`: id, from_user_id, to_user_id, currency ENUM('USDT','ALLI'), amount DECIMAL(38,18), note, idempotency_key,
created_at. Unique `(from_user_id, idempotency_key)`; indexes on both user ids; CHECKs for `amount > 0` and
`from_user_id <> to_user_id`.

`ledger_entries.kind` and `alli_entries.kind` gain `transfer_in` / `transfer_out` (appended to the lists migration 014
and 021 gave them). Both history tables are small; MariaDB rebuilds them for the ENUM change, so the deploy applies it
in the normal migration window.

## 4. Money movement (`src/services/transfers.js`)

`sendTransfer(ctx, { userId, to, currency, amount, note, idempotencyKey })`:

1. Idempotent replay returns the first answer (`duplicate: true`) and moves nothing.
2. Settings check (`transfersEnabled`, per-currency minimum and 24 h limit).
3. Resolve the recipient from `@username`, a bare username, or a deposit address; refuse self, missing and suspended.
4. Lock both `users` rows in ascending id order, then both `balances` rows (deadlock-safe; the balance lock is also
   what avoids MariaDB's `ER_CHECKREAD` when another transfer committed since this transaction's snapshot).
5. Free-tier rule: until the first membership purchase, a member can transfer only money they deposited themselves —
   the same `freeTierWithdrawable` used by withdrawals. Without it, free credit farmed on many accounts could be
   consolidated into one paying account. The ALLI own-funds query now subtracts `transfer_out` (money sent stays sent).
6. `ledger.post()` debit/credit for USDT; for ALLI, both `users.alli_balance` updates and both history rows.
7. Insert the `transfers` row, notify the recipient (`transfer_in`, email) and the sender (`transfer_out`, in-app).
8. The transaction runs at `READ COMMITTED` (`withTx(..., { isolation })`); with REPEATABLE READ MariaDB answers the
   conditional balance update with `ER_CHECKREAD` instead of using the committed row.

`listTransfers(db, userId, currency)` returns both directions, newest first, with the other member's username.

## 5. API

- `GET /api/me` gains `transfers: { enabled, usdt: { min, dailyLimit }, alli: { min, dailyLimit } }`.
- `POST /api/me/transfers` — `{ to, currency, amount, note? }` + `Idempotency-Key`; rate limit 5/min per member.
- `GET /api/me/transfers?currency=USDT|ALLI` — history, newest first.

Settings (defaults): `transfersEnabled: false`, `minTransferUsdt: '1'`, `dailyTransferUsdt: '500'`,
`minTransferAlli: '100'`, `dailyTransferAlli: '5000'`. Validated in `validateSettings` like the withdrawal keys.

Back office: a **Member-to-member transfers** card on Settings (switch + the four limits), and a **Transfers between
members** table on the member drawer.

**Ships dark**: `transfersEnabled` defaults to `false`. The owner turns it on from Settings once satisfied, and can
turn it off again instantly without a deploy.

## 6. Client (alli-app)

- `Transfer` type and `sendTransfer()` / `transfers()` in the API layer, implemented for `allirun`, `live` and `mock`
  so every data-source mode renders.
- `app/wallet/transfer.tsx`: recipient (`@username` or address), currency toggle, amount with balance and minimum,
  optional note, "instant and cannot be reversed" confirmation, success state.
- Wallet tab entry, history rows in the USDT and ALLI histories, notification labels for the two new kinds.
- The client always sends an `Idempotency-Key`, so a retried request cannot send twice.

## 7. Brand rename in the same change

The platform brand becomes **ALLI APP** everywhere a member reads it (app, emails, notifications, back office, docs).
Kept unchanged: the `ALLI RUN` walking-quest feature name, package names, PM2 services, DB names, env vars, domains
and API paths. The committed `web/` build is regenerated by `scripts/build-web.sh ../alli-app` at deploy time.

## 8. Testing

- Backend `test/transfers.test.js` (17 tests): USDT and ALLI moves, address/username resolution, self/unknown/suspended
  refusals, amounts and minimums, switch off, insufficient balance changes nothing, free tier for USDT and ALLI,
  idempotent replay, daily limit, 5 concurrent transfers (never overdraw, ledger equals balances), both-direction
  history, HTTP route with session.
- Full backend suite: 252/254 on MariaDB 13.1 locally; the 2 failures are the pre-existing `run-cycles` concurrency test
  that also fails on unmodified `main` under that server version (CI runs MariaDB 10.11).
- Client: Jest tests for the adapter, mock and validation; CI runs typecheck, lint and the bundle export.
- Not covered here: enabling transfers in production, and the deploy that rebuilds `web/`.

## 9. Open risks

- **Money transmission**: user-to-user value transfer may need legal/AML sign-off before launch, like the outstanding
  commission/token review. The switch default-off is the guard.
- **Free-tier logic** is the anti-farming guard and the subtlest part; it has the most tests, but any future change to
  withdrawal eligibility must consider transfers too.
- **Reversibility**: transfers are final by design. A wrong recipient is a staff `adjustment` (audited) or nothing.
- The ENUM change rebuilds the two history tables; that is a short lock on tables that hold one row per movement.

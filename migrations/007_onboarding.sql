-- Onboarding and Google sign-in.
--   wallet_address  the member's own wallet (public address only). The keys are created in the member's browser and
--                   shown to them once; the server never sees them.
--   onboarded_at    set when the member has seen the "wallet is ready" screen, so it appears once.
--                   Accounts that exist today are marked done: they have already onboarded.
--   google_sub      Google's stable id for the account, set the first time the member signs in with Google.
ALTER TABLE users
  ADD COLUMN wallet_address VARCHAR(42) NULL,
  ADD COLUMN onboarded_at   DATETIME NULL,
  ADD COLUMN google_sub     VARCHAR(64) NULL,
  ADD UNIQUE KEY uq_users_google_sub (google_sub);
UPDATE users SET onboarded_at = UTC_TIMESTAMP();

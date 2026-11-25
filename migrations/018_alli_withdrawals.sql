-- ALLI withdrawals: a member sends ALLI held in ALLI APP (users.alli_balance) to their own wallet. Same table, same
-- review and payout worker as USDT withdrawals; `currency` says which token, and the ALLI leaves and comes back
-- through alli_entries (kinds 'withdrawal' and 'withdrawal_reversal') instead of the USDT ledger.
ALTER TABLE withdrawals ADD COLUMN currency ENUM('USDT','ALLI') NOT NULL DEFAULT 'USDT' AFTER user_id;
ALTER TABLE withdrawals ADD KEY ix_withdrawals_user_currency (user_id, currency, id);
ALTER TABLE alli_entries MODIFY kind ENUM('swap','legacy_import','withdrawal','withdrawal_reversal') NOT NULL;
ALTER TABLE alli_entries ADD COLUMN withdrawal_id BIGINT UNSIGNED NULL AFTER star_entry_id;

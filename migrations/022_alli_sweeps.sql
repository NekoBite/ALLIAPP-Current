-- ALLI sweeping: ALLI deposited to members' deposit addresses (alli_deposits, 021) is moved into the hot wallet the same
-- way USDT is (015, 016): the hot wallet sends the deposit address its BNB gas if it has none, then the deposit address
-- sends its ALLI to the hot wallet. ALLI withdrawals are paid from there.
--
--   sweeps.currency          which token the sweep moves. last_deposit_id is a `deposits` id for USDT and an
--                            `alli_deposits` id for ALLI.
--   alli_deposits.sweep_id   the sweep that moved it (swept_at was already there).
ALTER TABLE sweeps ADD COLUMN currency ENUM('USDT','ALLI') NOT NULL DEFAULT 'USDT' AFTER user_id;
ALTER TABLE alli_deposits
  ADD COLUMN sweep_id BIGINT UNSIGNED NULL AFTER swept_at,
  ADD KEY ix_alli_deposits_unswept (swept_at, user_id, id);

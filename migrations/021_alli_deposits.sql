-- ALLI deposits: a member sends the ALLI token (BEP-20) to their own deposit address, the same address they deposit
-- USDT to, and it is added to the ALLI they hold in ALLI Run (users.alli_balance), next to the ALLI from stars.
--
-- The deposit watcher (services/deposits.js) and the live feed (services/liveDeposits.js) already look at every
-- Transfer into deposit addresses; they now ask for both tokens in the same eth_getLogs / eth_subscribe (an address
-- list), so watching ALLI costs no extra RPC calls.
--
--   alli_deposits          one row per ALLI Transfer log credited, like `deposits` for USDT. Its own table so every
--                          USDT sum over `deposits` (dashboard, sweeps, free-tier withdrawals, the books) stays USDT.
--                          unique (tx_hash, log_index): a log seen twice (live feed, backstop scan, credit-deposit
--                          script) is credited once.
--   alli_entries.kind      + 'deposit'
--   alli_entries.alli_deposit_id   the deposit a 'deposit' entry credited
--
-- Not swept yet: deposited ALLI stays at the member's deposit address (the deposit seed holds its key). ALLI
-- withdrawals are paid from the hot wallet's ALLI, as before.
CREATE TABLE alli_deposits (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  tx_hash       CHAR(66) NOT NULL,
  log_index     INT UNSIGNED NOT NULL,
  block_number  BIGINT UNSIGNED NOT NULL,
  from_address  CHAR(42) NOT NULL,
  amount        DECIMAL(38,18) NOT NULL,
  swept_at      DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_alli_deposits_log (tx_hash, log_index),
  KEY ix_alli_deposits_user (user_id, id),
  CONSTRAINT fk_alli_deposits_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE alli_entries MODIFY kind ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit') NOT NULL;
ALTER TABLE alli_entries ADD COLUMN alli_deposit_id BIGINT UNSIGNED NULL AFTER withdrawal_id,
  ADD CONSTRAINT fk_alli_entries_deposit FOREIGN KEY (alli_deposit_id) REFERENCES alli_deposits(id);

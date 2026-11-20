-- Deposit sweeping, with the treasury as the gas tank (the old AURA RUN system worked this way, at the client's request).
--
-- The treasury is a hot wallet: its private key is in .env.payout, read only by the payout worker, which now does
-- both jobs that need it: paying withdrawals and sweeping deposits. One process, so the treasury's nonces never clash.
--
-- A sweep moves the USDT sitting in one member's deposit address into the treasury:
--   ready     --deposit address short of BNB--> funding (the treasury sends it just enough BNB for gas)
--   funding   --gas transfer confirmed--> ready
--   ready     --deposit address has the gas--> sweeping (the deposit address sends its USDT to the treasury)
--   sweeping  --confirmed--> swept      (the member's deposits up to last_deposit_id are marked swept)
--   any step that reverts or is dropped goes back to ready and is tried again, at most max attempts, then failed
--   (staff look at it). Every transaction is saved before it is broadcast, and re-broadcast as is after a crash,
--   so gas is never sent twice and USDT never moves twice.
-- Member balances do not change: they are the ledger's, and the USDT was credited when it arrived.

CREATE TABLE sweeps (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id          BIGINT UNSIGNED NOT NULL,
  deposit_address  CHAR(42) NOT NULL,
  to_address       CHAR(42) NOT NULL,
  amount           DECIMAL(38,18) NOT NULL,
  last_deposit_id  BIGINT UNSIGNED NOT NULL,
  status           ENUM('ready','funding','sweeping','swept','failed') NOT NULL DEFAULT 'ready',
  attempts         INT UNSIGNED NOT NULL DEFAULT 0,
  gas_amount       DECIMAL(38,18) NULL,
  gas_tx_hash      CHAR(66) NULL,
  gas_raw_tx       TEXT NULL,
  gas_nonce        BIGINT UNSIGNED NULL,
  gas_total        DECIMAL(38,18) NOT NULL DEFAULT 0,
  sweep_tx_hash    CHAR(66) NULL,
  sweep_raw_tx     TEXT NULL,
  sweep_nonce      BIGINT UNSIGNED NULL,
  block_number     BIGINT UNSIGNED NULL,
  error            VARCHAR(1000) NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  swept_at         DATETIME NULL,
  KEY ix_sweeps_status (status, id),
  KEY ix_sweeps_user (user_id, id),
  CONSTRAINT fk_sweeps_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE deposits
  ADD COLUMN sweep_id BIGINT UNSIGNED NULL AFTER swept_at,
  ADD KEY ix_deposits_unswept (swept_at, user_id, id);

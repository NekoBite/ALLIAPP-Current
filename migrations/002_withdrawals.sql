-- Withdrawals: user requests -> (admin approval) -> payout worker signs, broadcasts, confirms.
--
-- Status flow:
--   pending_review --approve--> approved --worker signs--> sending --confirmed--> sent
--   pending_review --reject/cancel--> rejected / cancelled            (amount refunded)
--   sending --reverted on chain--> failed                             (amount refunded)
--
-- The worker stores the signed transaction BEFORE broadcasting it. After a crash it re-broadcasts
-- that exact transaction (same hash) instead of signing a new one, so a withdrawal is never paid twice.

CREATE TABLE withdrawals (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id          BIGINT UNSIGNED NOT NULL,
  to_address       CHAR(42) NOT NULL,
  amount           DECIMAL(38,18) NOT NULL,   -- debited from the user's balance
  fee              DECIMAL(38,18) NOT NULL,   -- kept by the platform
  net_amount       DECIMAL(38,18) NOT NULL,   -- amount - fee: what is sent on chain
  status           ENUM('pending_review','approved','sending','sent','failed','rejected','cancelled') NOT NULL,
  config_version_id BIGINT UNSIGNED NOT NULL,
  idempotency_key  VARCHAR(64) NULL,
  reviewed_by      BIGINT UNSIGNED NULL,
  reviewed_at      DATETIME NULL,
  reason           VARCHAR(500) NULL,
  tx_hash          CHAR(66) NULL,
  raw_tx           TEXT NULL,
  tx_nonce         BIGINT UNSIGNED NULL,
  broadcast_at     DATETIME NULL,
  block_number     BIGINT UNSIGNED NULL,
  sent_at          DATETIME NULL,
  error            VARCHAR(1000) NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_withdrawals_idem (user_id, idempotency_key),
  UNIQUE KEY uq_withdrawals_tx (tx_hash),
  KEY ix_withdrawals_status (status, id),
  KEY ix_withdrawals_user (user_id, id),
  CONSTRAINT fk_withdrawals_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_withdrawals_config FOREIGN KEY (config_version_id) REFERENCES config_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Worker status notes (payout wallet balances, last message) outgrew 255 characters.
ALTER TABLE worker_state MODIFY value TEXT NOT NULL;

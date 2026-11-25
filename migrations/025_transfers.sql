-- Member-to-member transfers: USDT and in-app ALLI can be sent to another member instantly.
--
-- A transfer is one atomic move: the sender is debited and the recipient credited in the same transaction, through
-- ledger.post() (USDT) and users.alli_balance with its history row (ALLI). No chain transaction is involved, so there
-- is no fee, no review step and nothing to reverse: an internal transfer is final. Staff corrections still use the
-- existing adjustment path, which is audited.
--
-- The `transfers` table is history, not a balance: balances keep moving only through the ledger and the ALLI entries.
-- The idempotency key is what makes a retried phone request safe (a lost response must not send twice).
CREATE TABLE transfers (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  from_user_id       BIGINT UNSIGNED NOT NULL,
  to_user_id         BIGINT UNSIGNED NOT NULL,
  currency           ENUM('USDT','ALLI') NOT NULL,
  amount             DECIMAL(38,18) NOT NULL,
  -- What the sender typed for the recipient ("lunch money"); shown to both members.
  note               VARCHAR(140) NULL,
  idempotency_key    VARCHAR(64) NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_transfers_idem (from_user_id, idempotency_key),
  KEY ix_transfers_from (from_user_id, id),
  KEY ix_transfers_to (to_user_id, id),
  CONSTRAINT fk_transfers_from FOREIGN KEY (from_user_id) REFERENCES users(id),
  CONSTRAINT fk_transfers_to FOREIGN KEY (to_user_id) REFERENCES users(id),
  CONSTRAINT chk_transfers_not_self CHECK (from_user_id <> to_user_id),
  CONSTRAINT chk_transfers_amount CHECK (amount > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The two new history kinds, appended to the lists migration 014 gave these tables.
ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import','transfer_in','transfer_out') NOT NULL;
ALTER TABLE alli_entries MODIFY kind
  ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_in','transfer_out') NOT NULL;

-- Transfers between members. A member who "withdraws" USDT, or ALLI held in ALLI Run, to ANOTHER MEMBER's deposit address
-- is not sent on chain: the amount moves from their balance to the owner of that deposit address inside ALLI Run, at once
-- and without gas. The tokens stay where they are (swept into the hot wallet), so nothing is owed on chain by either side.
--
--   transfers                one row per transfer: who, to whom, how much, and the deposit address it was sent to.
--   ledger_entries.kind      + 'transfer_out' (the sender, negative) and 'transfer_in' (the receiver, positive); ref_type
--                            'transfer', ref_id the transfers row, for USDT.
--   alli_entries.kind        the same for ALLI held in ALLI Run; alli_entries.transfer_id the transfers row.
--
-- The back office turns it on and sets the minimums and daily limits (settings transfersEnabled, minTransfer,
-- minAlliTransfer, dailyTransferLimit, dailyAlliTransferLimit).
CREATE TABLE transfers (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  from_user_id     BIGINT UNSIGNED NOT NULL,
  to_user_id       BIGINT UNSIGNED NOT NULL,
  currency         ENUM('USDT','ALLI') NOT NULL,
  amount           DECIMAL(38,18) NOT NULL,
  to_address       CHAR(42) NOT NULL,
  idempotency_key  VARCHAR(64) NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_transfers_key (from_user_id, idempotency_key),
  KEY ix_transfers_from (from_user_id, id),
  KEY ix_transfers_to (to_user_id, id),
  CONSTRAINT fk_transfers_from FOREIGN KEY (from_user_id) REFERENCES users(id),
  CONSTRAINT fk_transfers_to FOREIGN KEY (to_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import','transfer_out','transfer_in') NOT NULL;

ALTER TABLE alli_entries
  MODIFY kind ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_out','transfer_in') NOT NULL;
ALTER TABLE alli_entries
  ADD COLUMN transfer_id BIGINT UNSIGNED NULL AFTER alli_deposit_id,
  ADD CONSTRAINT fk_alli_entries_transfer FOREIGN KEY (transfer_id) REFERENCES transfers(id);

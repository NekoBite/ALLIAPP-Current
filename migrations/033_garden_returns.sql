-- What a Garden seed comes out as is now a setting of its pool, ALLI or USDT, apart from what it was paid with
-- (docs/project-spec.md, GAR-19). Each stake keeps its own, fixed on planting day.
--
-- `alli_returned_on_sale` stays the ALLI a stake returns (NULL when it returns USDT), so every sum of ALLI owed is still
-- right. Stakes planted before this return ALLI, as they were sold.
ALTER TABLE garden_stakes
  ADD COLUMN return_currency ENUM('ALLI','USDT') NOT NULL DEFAULT 'ALLI' AFTER alli_paid,
  ADD COLUMN usdt_returned_on_sale DECIMAL(38,18) NULL AFTER alli_returned_on_sale;

ALTER TABLE garden_unstakes
  ADD COLUMN usdt_returned DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER alli_returned,
  ADD COLUMN ledger_entry_id BIGINT UNSIGNED NULL AFTER alli_entry_id,
  ADD COLUMN idempotency_key VARCHAR(64) NULL,
  ADD CONSTRAINT fk_garden_unstakes_ledger FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id);
-- The key moves here from the ALLI history, which a USDT payout does not write to.
UPDATE garden_unstakes u JOIN alli_entries e ON e.id = u.alli_entry_id SET u.idempotency_key = e.idempotency_key;
ALTER TABLE garden_unstakes ADD UNIQUE KEY uq_garden_unstakes_key (user_id, idempotency_key);

ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import','transfer_in','transfer_out',
                   'garden_plant','garden_reward','garden_commission','garden_unstake') NOT NULL;

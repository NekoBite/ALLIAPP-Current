-- Bulk run-cycle grants from the back office: the same number of run cycles given to many members in one go.
--
--   run_cycle_batches     one row per bulk grant
--     idempotency_key     the confirm dialog's key: a double click or a retried request gives the cycles once
--     change              run cycles given to each member (positive: bulk only adds)
--     reason              internal, for staff only; note: optional text shown to each member in their history
--     target              how the members were chosen ('selected' or 'filter') and the filter, as JSON text
--     members             how many members got the cycles; skipped: chosen but not eligible (suspended or staff)
--   run_cycle_entries     batch_id links each member's entry to its batch. Each member still gets a normal
--                         'admin_adjustment' entry, so their history and the staff view need nothing new.
--
-- Additive only: the code running before this migration keeps working after it.
CREATE TABLE run_cycle_batches (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  idempotency_key    VARCHAR(64) NOT NULL,
  actor_id           BIGINT UNSIGNED NOT NULL,
  `change`           INT NOT NULL,
  reason             VARCHAR(300) NOT NULL,
  note               VARCHAR(200) NULL,
  target             TEXT NOT NULL,
  members            INT UNSIGNED NOT NULL,
  skipped            INT UNSIGNED NOT NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_run_cycle_batch_idem (idempotency_key),
  CONSTRAINT fk_run_cycle_batch_actor FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE run_cycle_entries
  ADD COLUMN batch_id BIGINT UNSIGNED NULL AFTER run_id,
  ADD CONSTRAINT fk_run_cycle_batch FOREIGN KEY (batch_id) REFERENCES run_cycle_batches(id);

-- Starting a run uses one run cycle, with or without a membership. This adds the record of each run and gives every existing
-- non-staff account that has no run cycles one free cycle, so it can try a run.
--
--   runs                  one row per run started
--     source              'app' (the mobile app) or 'web' (the "Start test run" button on the member site)
--     membership_active   whether the member had an active membership when it started; 0 = a test run
--     idempotency_key     optional: a retried request with the same key does not use a second cycle
--   run_cycle_entries     new kinds: 'run' (-1 when a run starts) and 'trial_topup' (the one-time free cycle below)
--                         `run_id` links a 'run' entry to its row in `runs`
--
-- Not money: no ledger entry, no commission, no revenue. Starting a run never changes who earns commission.
CREATE TABLE runs (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id            BIGINT UNSIGNED NOT NULL,
  source             ENUM('app','web') NOT NULL,
  membership_active  TINYINT(1) NOT NULL,
  idempotency_key    VARCHAR(64) NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_runs_idem (user_id, idempotency_key),
  KEY ix_runs_user (user_id, id),
  CONSTRAINT fk_runs_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE run_cycle_entries
  MODIFY kind ENUM('signup','admin_adjustment','run','trial_topup') NOT NULL,
  ADD COLUMN run_id BIGINT UNSIGNED NULL AFTER actor_id,
  ADD CONSTRAINT fk_run_cycle_run FOREIGN KEY (run_id) REFERENCES runs(id);

-- Setting (a new settings version, visible in the settings history): the "Start test run" button on the member site.
-- It is on by default; switching it off removes the button and refuses web test runs. The app's endpoint is unaffected.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.webTestRun', TRUE),
       'Test run button on the member site: on'
  FROM config_versions ORDER BY id DESC LIMIT 1;

-- ===== one-time top-up =====
-- Every existing non-staff account with no run cycles AND no run-cycle history at all (it never got the free sign-up cycle, was
-- never adjusted by staff and never bought anything) gets one cycle, recorded in its run-cycle history. An account whose cycles
-- staff removed has history, so it is left alone. Runs once, with this migration.
CREATE TEMPORARY TABLE _trial_topup (user_id BIGINT UNSIGNED PRIMARY KEY) AS
  SELECT u.id AS user_id FROM users u
   WHERE u.role NOT IN ('admin','superadmin')
     AND u.run_cycles = 0
     AND NOT EXISTS (SELECT 1 FROM run_cycle_entries e WHERE e.user_id = u.id);
INSERT INTO run_cycle_entries (user_id, kind, amount, balance_after, grant_key)
  SELECT user_id, 'trial_topup', 1, 1, 'trial_topup' FROM _trial_topup;
UPDATE users u JOIN _trial_topup t ON t.user_id = u.id SET u.run_cycles = 1;
DROP TEMPORARY TABLE _trial_topup;

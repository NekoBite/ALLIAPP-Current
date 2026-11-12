-- Run cycles that were not bought: the free sign-up run cycle and manual changes by staff.
-- Bought run cycles stay in `purchases`; this table never counts as revenue and never pays commission.
--
--   amount          signed change to users.run_cycles
--   balance_after   the member's run cycles right after the change, so the history reads like a statement
--   grant_key       'signup' on the free sign-up grant, NULL otherwise. UNIQUE (user_id, grant_key) lets the
--                   database itself refuse a second sign-up grant, whatever retries or double-clicks happen.
--   reason          internal, for staff only (never shown to the member)
--   note            optional text shown to the member in their history
--   actor_id        the staff member who made a manual change; NULL for the sign-up grant
--
-- Accounts that exist today do not get a sign-up grant: it is for new sign-ups only.
CREATE TABLE run_cycle_entries (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id            BIGINT UNSIGNED NOT NULL,
  kind               ENUM('signup','admin_adjustment') NOT NULL,
  amount             INT NOT NULL,
  balance_after      INT UNSIGNED NOT NULL,
  grant_key          VARCHAR(20) NULL,
  reason             VARCHAR(300) NULL,
  note               VARCHAR(200) NULL,
  actor_id           BIGINT UNSIGNED NULL,
  config_version_id  BIGINT UNSIGNED NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_run_cycle_grant (user_id, grant_key),
  KEY ix_run_cycle_user (user_id, id),
  CONSTRAINT fk_run_cycle_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_run_cycle_actor FOREIGN KEY (actor_id) REFERENCES users(id),
  CONSTRAINT fk_run_cycle_config FOREIGN KEY (config_version_id) REFERENCES config_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Settings: 1 free run cycle at sign-up (0 turns it off), and at most 300 run cycles per manual change.
-- A new settings version is written, so the change is visible in the settings history.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.signupRunCycles', 1, '$.maxRunCycleAdjustment', 300),
       'Free sign-up run cycle (1) and the limit for one manual run-cycle change (300)'
  FROM config_versions ORDER BY id DESC LIMIT 1;

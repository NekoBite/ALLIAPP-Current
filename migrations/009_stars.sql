-- Alli stars: a balance per member, changed by staff for now.
-- Stars are NOT money in this system: no ledger entry, no commission, no revenue. They cannot be redeemed yet, and
-- nothing awards them automatically yet (step counting and the earning rules are not built).
--
--   users.stars          the member's current stars
--   star_entries         one signed row per change, with the member's total after it, like run_cycle_entries
--     kind               only 'admin_adjustment' for now; earning and redeeming get their own kinds when they exist
--     reason             internal, for staff only (never shown to the member)
--     note               optional text shown to the member in their history
--     actor_id           the staff member who made the change
ALTER TABLE users ADD COLUMN stars INT UNSIGNED NOT NULL DEFAULT 0 AFTER run_cycles;

CREATE TABLE star_entries (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id            BIGINT UNSIGNED NOT NULL,
  kind               ENUM('admin_adjustment') NOT NULL,
  amount             INT NOT NULL,
  balance_after      INT UNSIGNED NOT NULL,
  reason             VARCHAR(300) NULL,
  note               VARCHAR(200) NULL,
  actor_id           BIGINT UNSIGNED NULL,
  config_version_id  BIGINT UNSIGNED NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_star_entries_user (user_id, id),
  CONSTRAINT fk_star_entries_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_star_entries_actor FOREIGN KEY (actor_id) REFERENCES users(id),
  CONSTRAINT fk_star_entries_config FOREIGN KEY (config_version_id) REFERENCES config_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Settings (a new settings version, visible in the settings history):
--   starValue              reference value of one star in USD, shown on the site. '0' hides it. Display only.
--   maxStarAdjustment      the most stars one manual change may add or remove. Low on purpose: a star has a
--                          reference value of 1 USD.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.starValue', '1', '$.maxStarAdjustment', 100),
       'Alli stars: reference value 1 USD per star (display only), limit 100 stars per manual change'
  FROM config_versions ORDER BY id DESC LIMIT 1;

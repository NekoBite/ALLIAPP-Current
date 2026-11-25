-- Step rewards: stars for steps, per shoe tier, and the star → ALLI swap.
--
-- How a run pays (see src/services/runs.js):
--   * Starting a run needs at least one run cycle but uses none.
--   * Every `stepsPerReward` steps (200 for every tier at launch) is one reward: it uses one run cycle and pays the
--     tier's `starsPerReward` stars. Rewards are collected all at once when the run stops; the app stops the run by
--     itself when the member runs out of run cycles or reaches the tier's daily star limit.
--   * Steps left over that did not make a whole reward are kept (users.step_carry) and count towards the next run.
--
--   users.shoe_tier          the member's shoe (NFT model): leather, silver or gold. Everyone starts on leather.
--   users.step_carry         steps saved from earlier runs, always fewer than one reward's worth
--   users.alli_balance       ALLI from swapping stars, held in ALLI APP (not sent on-chain yet)
--
--   runs.*                   a run now has a life: active → finished, with the steps the device counted, the steps
--                            credited (capped by the time the run took), the carry before and after, the run cycles
--                            used and the stars paid. Rows from before this change are finished runs that used one
--                            cycle when they started.
--   run_cycle_entries.kind   'reward': run cycles used for the stars of one run (the old 'run' kind is a cycle used
--                            at the start of a run, before this change)
--   star_entries.kind        'run' (stars from a run) and 'swap' (stars swapped for ALLI)
--   alli_entries             one signed row per change of users.alli_balance, like star_entries

ALTER TABLE users
  ADD COLUMN shoe_tier ENUM('leather','silver','gold') NOT NULL DEFAULT 'leather' AFTER stars,
  ADD COLUMN step_carry INT UNSIGNED NOT NULL DEFAULT 0 AFTER shoe_tier,
  ADD COLUMN alli_balance DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER step_carry;

ALTER TABLE runs
  ADD COLUMN status ENUM('active','finished') NOT NULL DEFAULT 'finished' AFTER membership_active,
  ADD COLUMN shoe_tier ENUM('leather','silver','gold') NULL AFTER status,
  ADD COLUMN steps_per_reward INT UNSIGNED NULL AFTER shoe_tier,
  ADD COLUMN stars_per_reward INT UNSIGNED NULL AFTER steps_per_reward,
  ADD COLUMN steps INT UNSIGNED NOT NULL DEFAULT 0 AFTER stars_per_reward,
  ADD COLUMN steps_credited INT UNSIGNED NOT NULL DEFAULT 0 AFTER steps,
  ADD COLUMN carry_start INT UNSIGNED NOT NULL DEFAULT 0 AFTER steps_credited,
  ADD COLUMN carry_end INT UNSIGNED NULL AFTER carry_start,
  ADD COLUMN cycles_used INT UNSIGNED NOT NULL DEFAULT 0 AFTER carry_end,
  ADD COLUMN stars_earned INT UNSIGNED NOT NULL DEFAULT 0 AFTER cycles_used,
  ADD COLUMN end_reason ENUM('stopped','out_of_cycles','daily_limit','expired','replaced') NULL AFTER stars_earned,
  ADD COLUMN last_checkpoint_at DATETIME NULL AFTER end_reason,
  ADD COLUMN ended_at DATETIME NULL AFTER last_checkpoint_at,
  ADD KEY ix_runs_status (user_id, status);
UPDATE runs SET cycles_used = 1, ended_at = created_at WHERE status = 'finished' AND ended_at IS NULL;
ALTER TABLE runs MODIFY status ENUM('active','finished') NOT NULL DEFAULT 'active';

ALTER TABLE run_cycle_entries
  MODIFY kind ENUM('signup','admin_adjustment','run','trial_topup','reward') NOT NULL;

ALTER TABLE star_entries
  MODIFY kind ENUM('admin_adjustment','run','swap') NOT NULL,
  ADD COLUMN run_id BIGINT UNSIGNED NULL AFTER actor_id,
  ADD CONSTRAINT fk_star_entries_run FOREIGN KEY (run_id) REFERENCES runs(id);

CREATE TABLE alli_entries (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id            BIGINT UNSIGNED NOT NULL,
  kind               ENUM('swap') NOT NULL,
  amount             DECIMAL(38,18) NOT NULL,
  balance_after      DECIMAL(38,18) NOT NULL,
  stars              INT UNSIGNED NULL,          -- swap: stars given up
  star_value         DECIMAL(38,18) NULL,        -- swap: USDT value of one star at the time
  alli_price         DECIMAL(38,18) NULL,        -- swap: USDT price of one ALLI at the time
  star_entry_id      BIGINT UNSIGNED NULL,
  idempotency_key    VARCHAR(64) NULL,
  config_version_id  BIGINT UNSIGNED NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_alli_entries_idem (user_id, idempotency_key),
  KEY ix_alli_entries_user (user_id, id),
  CONSTRAINT fk_alli_entries_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_alli_entries_star FOREIGN KEY (star_entry_id) REFERENCES star_entries(id),
  CONSTRAINT fk_alli_entries_config FOREIGN KEY (config_version_id) REFERENCES config_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Settings (a new settings version, visible in the settings history):
--   shoeTiers           per tier: steps per reward, stars per reward, daily star limit (0 = none), run cycles granted
--                       per membership purchase or renewal, and whether the tier can run. Replaces
--                       runCyclesPerMembership, which is no longer used.
--   maxStepsPerMinute   the most steps a run can be credited per minute it lasted (the step counter's own cap is
--                       4 a second), so a faked step count cannot pay more than a real run could
--   alliPriceUsdt       USDT price of one ALLI, for the swap. '0' until staff set it, which keeps the swap closed.
--   swapEnabled         the star → ALLI swap; off until staff set the ALLI price and turn it on
--   swapMinStars        the fewest stars one swap can take
--   extraRunPrice       0.8333333 USDT a run cycle, only if extra runs were not for sale (price 0) before
--   extraRunMaxPerMonth 30 a month, only if it was still the old default of 300
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config,
         '$.shoeTiers', JSON_OBJECT(
           'leather', JSON_OBJECT('stepsPerReward', 200, 'starsPerReward', 1, 'dailyStarLimit', 0, 'runsPerRenewal', 1, 'active', TRUE),
           'silver',  JSON_OBJECT('stepsPerReward', 200, 'starsPerReward', 1, 'dailyStarLimit', 0, 'runsPerRenewal', 30, 'active', TRUE),
           'gold',    JSON_OBJECT('stepsPerReward', 200, 'starsPerReward', 2, 'dailyStarLimit', 0, 'runsPerRenewal', 30, 'active', TRUE)),
         '$.maxStepsPerMinute', 240,
         '$.alliPriceUsdt', '0',
         '$.swapEnabled', FALSE,
         '$.swapMinStars', 1,
         '$.extraRunPrice',
           IF(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(config, '$.extraRunPrice')), '0') + 0 = 0, '0.8333333',
              JSON_UNQUOTE(JSON_EXTRACT(config, '$.extraRunPrice'))),
         '$.extraRunMaxPerMonth',
           IF(COALESCE(JSON_EXTRACT(config, '$.extraRunMaxPerMonth'), 300) = 300, 30, CAST(JSON_EXTRACT(config, '$.extraRunMaxPerMonth') AS SIGNED))),
       'Step rewards: 1 star per 200 steps (gold 2), leftover steps saved; extra run cycles 0.8333333 USDT, up to 30 a month; star → ALLI swap (off until the ALLI price is set)'
  FROM config_versions ORDER BY id DESC LIMIT 1;

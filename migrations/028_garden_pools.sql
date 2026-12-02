-- Garden staking, five pools (docs/garden-design.md, "Five pools"). Replaces the two-tree rain model of 027.
--
-- Each sale pays each pool a staff-set percentage of its price. A pool is shared by seed: a staker with N seeds gets
-- N ÷ the pool's size in seeds of it (1,000 seeds of 1,000,000 ALLI = 1,000,000,000 ALLI), straight into their USDT
-- balance in the sale's own transaction, and the seeds nobody holds leave their part with the platform. Members then
-- "pick up" the fruit: a record and a popup, no money moves then. Staked ALLI leaves `users.alli_balance` through an
-- alli_entries row ('garden_stake') and comes back the same way ('garden_unstake').
--
-- 027's trees carry over: a Mango becomes an Investors stake, a Cherry a USDT-tree stake, each tree one seed.

-- Pools: one row each, with what is staked and what has been paid and kept.
DELETE FROM garden_pools;
ALTER TABLE garden_pools
  MODIFY pool ENUM('members','public','investors','owner','usdt') NOT NULL,
  DROP COLUMN total_value,
  DROP COLUMN acc_per_unit,
  DROP COLUMN picked_total,
  ADD COLUMN seeds_staked BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER pool,
  ADD COLUMN paid_total DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER rain_total,
  ADD COLUMN kept_total DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER paid_total;
INSERT INTO garden_pools (pool) VALUES ('members'), ('public'), ('investors'), ('owner'), ('usdt');

-- Stakes: `trees` is now the number of seeds; `tree` names the pool.
ALTER TABLE garden_stakes MODIFY tree ENUM('mango','cherry','members','public','investors','owner','usdt') NOT NULL;
UPDATE garden_stakes SET tree = 'investors' WHERE tree = 'mango';
UPDATE garden_stakes SET tree = 'usdt' WHERE tree = 'cherry';
ALTER TABLE garden_stakes
  MODIFY tree ENUM('members','public','investors','owner','usdt') NOT NULL,
  DROP COLUMN acc_at_last_pick,
  DROP COLUMN last_inflow_picked,
  ADD COLUMN seed_size DECIMAL(38,18) NULL AFTER trees,
  -- Paid into the wallet but not yet picked up in the app (the fruit on the tree), and how many sales that is.
  ADD COLUMN unpicked DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER alli_returned_on_sale,
  ADD COLUMN unpicked_sales INT UNSIGNED NOT NULL DEFAULT 0 AFTER unpicked,
  ADD COLUMN earned_total DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER unpicked_sales;
UPDATE garden_stakes SET seed_size = price_per_tree WHERE seed_size IS NULL;
UPDATE garden_pools p SET seeds_staked = (SELECT COALESCE(SUM(s.trees), 0) FROM garden_stakes s WHERE s.tree = p.pool AND s.status = 'active');

-- One row per pool per sale: what the pool was owed, what each seed got, what was paid and what was kept.
DELETE FROM garden_inflows;
ALTER TABLE garden_inflows
  MODIFY pool ENUM('members','public','investors','owner','usdt') NOT NULL,
  DROP COLUMN acc_after,
  ADD COLUMN per_seed DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER rain,
  ADD COLUMN seeds BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER per_seed,
  ADD COLUMN paid DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER seeds,
  ADD COLUMN kept DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER paid;

-- A pick-up is now a record of fruit seen, not a payment: the money reached the wallet at the sale.
DELETE FROM garden_picks;
ALTER TABLE garden_picks
  MODIFY stake_id BIGINT UNSIGNED NULL,
  MODIFY from_inflow BIGINT UNSIGNED NULL,
  MODIFY to_inflow BIGINT UNSIGNED NULL,
  ADD COLUMN sales INT UNSIGNED NOT NULL DEFAULT 0 AFTER amount;
UPDATE garden_stakes SET unpicked = 0, unpicked_sales = 0;

-- Taking ALLI out of a stake, all or part of it, after the lock.
CREATE TABLE garden_unstakes (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  stake_id       BIGINT UNSIGNED NOT NULL,
  user_id        BIGINT UNSIGNED NOT NULL,
  seeds          INT UNSIGNED NOT NULL,
  alli_returned  DECIMAL(38,18) NOT NULL,
  alli_entry_id  BIGINT UNSIGNED NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_garden_unstakes_user (user_id, id),
  CONSTRAINT fk_garden_unstakes_stake FOREIGN KEY (stake_id) REFERENCES garden_stakes(id),
  CONSTRAINT fk_garden_unstakes_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_garden_unstakes_alli FOREIGN KEY (alli_entry_id) REFERENCES alli_entries(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The rest of each sale's split, recorded for the back office: buyback and the team fund.
CREATE TABLE garden_allocations (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  purchase_id      BIGINT UNSIGNED NOT NULL,
  bucket           ENUM('buyback','team') NOT NULL,
  amount           DECIMAL(38,18) NOT NULL,
  settings_version BIGINT UNSIGNED NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_garden_allocations (purchase_id, bucket),
  CONSTRAINT fk_garden_allocations_purchase FOREIGN KEY (purchase_id) REFERENCES purchases(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE alli_entries MODIFY kind
  ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_in','transfer_out',
       'garden_sellback','garden_commission','garden_stake','garden_unstake') NOT NULL;

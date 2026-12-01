-- Garden v2: staking trees that grow fruit (docs/garden-design.md, and alli-app docs/garden-staking-design.md).
--
-- Two pools, Mango (planted in ALLI by staff) and Cherry (planted in USDT by members). Every Run sale books "rain" to each
-- pool's running number `acc_per_unit` (rain per unit of tree value, scaled by 10^36), in the sale's own transaction.
-- A grove (one planting of N trees) owns `value × (acc now − acc at its last pick)` of it, worked out on read: nothing is
-- written per tree when rain falls. USDT moves only through the ledger and ALLI only with an alli_entries row.

CREATE TABLE garden_pools (
  pool          ENUM('mango','cherry') PRIMARY KEY,
  -- What every live grove in the pool is worth, in USDT: the weight each grove shares rain by.
  total_value   DECIMAL(38,18) NOT NULL DEFAULT 0,
  -- USDT of rain per USDT of tree value since the beginning, scaled by 10^36 and floored.
  acc_per_unit  DECIMAL(65,0)  NOT NULL DEFAULT 0,
  -- Everything ever booked to the pool, and everything ever picked from it: unpicked owed and dust follow from these.
  rain_total    DECIMAL(38,18) NOT NULL DEFAULT 0,
  picked_total  DECIMAL(38,18) NOT NULL DEFAULT 0,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO garden_pools (pool) VALUES ('mango'), ('cherry');

CREATE TABLE garden_stakes (
  id                    BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id               BIGINT UNSIGNED NOT NULL,
  tree                  ENUM('mango','cherry') NOT NULL,
  trees                 INT UNSIGNED NOT NULL,
  -- Price per tree in `price_currency`: ALLI for a Mango, USDT for a Cherry. Fixed at planting.
  price_per_tree        DECIMAL(38,18) NULL,
  price_currency        ENUM('ALLI','USDT') NULL,
  -- The grove's weight in its pool, in USDT: Cherry = trees × price; Mango = trees × price × alli_price_at_plant.
  value                 DECIMAL(38,18) NULL,
  usdt_paid             DECIMAL(38,18) NULL,          -- Cherry: debited from the member
  alli_paid             DECIMAL(38,18) NULL,          -- Mango: held for the member (paid to the client OTC, outside the app)
  alli_price_at_plant   DECIMAL(38,18) NULL,
  -- What a sell-back pays, in ALLI: fixed at planting, never re-priced.
  alli_returned_on_sale DECIMAL(38,18) NULL,
  status                ENUM('pending_approval','active','sold','rejected') NOT NULL,
  planted_at            DATETIME NULL,
  lock_until            DATETIME NULL,
  source                ENUM('staff_otc','self') NOT NULL,
  otc_ref               VARCHAR(120) NULL,
  reason                VARCHAR(500) NULL,
  note                  VARCHAR(500) NULL,             -- shown to the member
  -- Where the grove's picked-up-to point is: the pool's running number and last inflow when it was planted or last picked.
  acc_at_last_pick      DECIMAL(65,0) NOT NULL DEFAULT 0,
  last_inflow_picked    BIGINT UNSIGNED NOT NULL DEFAULT 0,
  -- A seed becomes a tree when its owner first does a daily activity. Display only: it never touches money.
  grown_at              DATETIME NULL,
  planted_by            BIGINT UNSIGNED NULL,
  approved_by           BIGINT UNSIGNED NULL,
  settings_version      BIGINT UNSIGNED NULL,
  idempotency_key       VARCHAR(64) NULL,
  sold_at               DATETIME NULL,
  created_at            DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_garden_stakes_idem (user_id, idempotency_key),
  KEY ix_garden_stakes_user (user_id, id),
  KEY ix_garden_stakes_pool (tree, status),
  CONSTRAINT fk_garden_stakes_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_garden_stakes_planter FOREIGN KEY (planted_by) REFERENCES users(id),
  CONSTRAINT fk_garden_stakes_approver FOREIGN KEY (approved_by) REFERENCES users(id),
  CONSTRAINT chk_garden_stakes_trees CHECK (trees > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per pool per Run sale that booked rain. The UNIQUE key is what makes booking idempotent.
CREATE TABLE garden_inflows (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  pool              ENUM('mango','cherry') NOT NULL,
  purchase_id       BIGINT UNSIGNED NOT NULL,
  profit            DECIMAL(38,18) NOT NULL,           -- price minus the commission paid on the sale
  rain              DECIMAL(38,18) NOT NULL,           -- this pool's part of profit × share
  acc_after         DECIMAL(65,0)  NOT NULL,
  settings_version  BIGINT UNSIGNED NULL,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_garden_inflows_sale (purchase_id, pool),
  KEY ix_garden_inflows_pool (pool, id),
  CONSTRAINT fk_garden_inflows_purchase FOREIGN KEY (purchase_id) REFERENCES purchases(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A pick: the amount revealed, moved to the member's USDT balance through the ledger.
CREATE TABLE garden_picks (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  stake_id         BIGINT UNSIGNED NOT NULL,
  user_id          BIGINT UNSIGNED NOT NULL,
  from_inflow      BIGINT UNSIGNED NOT NULL,           -- exclusive
  to_inflow        BIGINT UNSIGNED NOT NULL,           -- inclusive
  amount           DECIMAL(38,18) NOT NULL,
  ledger_entry_id  BIGINT UNSIGNED NULL,
  sale             TINYINT(1) NOT NULL DEFAULT 0,      -- picked by a sell-back
  idempotency_key  VARCHAR(64) NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_garden_picks_idem (user_id, idempotency_key),
  KEY ix_garden_picks_user (user_id, id),
  KEY ix_garden_picks_stake (stake_id, id),
  CONSTRAINT fk_garden_picks_stake FOREIGN KEY (stake_id) REFERENCES garden_stakes(id),
  CONSTRAINT fk_garden_picks_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE garden_sales (
  stake_id        BIGINT UNSIGNED PRIMARY KEY,
  alli_returned   DECIMAL(38,18) NOT NULL,
  fruit_picked    DECIMAL(38,18) NOT NULL,
  alli_entry_id   BIGINT UNSIGNED NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_garden_sales_stake FOREIGN KEY (stake_id) REFERENCES garden_stakes(id),
  CONSTRAINT fk_garden_sales_alli FOREIGN KEY (alli_entry_id) REFERENCES alli_entries(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Garden referral commission, paid in the planting's own transaction. Cherry pays USDT (ledger), Mango pays ALLI.
CREATE TABLE garden_commissions (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  stake_id         BIGINT UNSIGNED NOT NULL,
  sponsor_id       BIGINT UNSIGNED NOT NULL,
  generation       INT UNSIGNED NOT NULL,
  rule             VARCHAR(40) NOT NULL,
  currency         ENUM('ALLI','USDT') NOT NULL,
  amount           DECIMAL(38,18) NOT NULL,
  ledger_entry_id  BIGINT UNSIGNED NULL,
  alli_entry_id    BIGINT UNSIGNED NULL,
  settings_version BIGINT UNSIGNED NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_garden_commissions_stake (stake_id),
  KEY ix_garden_commissions_sponsor (sponsor_id, id),
  CONSTRAINT fk_garden_commissions_stake FOREIGN KEY (stake_id) REFERENCES garden_stakes(id),
  CONSTRAINT fk_garden_commissions_sponsor FOREIGN KEY (sponsor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The play layer. No money columns: nothing here can change a stake, a share or a fruit.
CREATE TABLE garden_activity_plays (
  user_id    BIGINT UNSIGNED NOT NULL,
  activity   VARCHAR(40) NOT NULL,
  day        DATE NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, activity, day),
  CONSTRAINT fk_garden_plays_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- New history kinds, appended to the lists migration 025 gave these tables.
ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import','transfer_in','transfer_out',
                   'garden_plant','garden_reward','garden_commission') NOT NULL;
ALTER TABLE alli_entries MODIFY kind
  ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_in','transfer_out',
       'garden_sellback','garden_commission') NOT NULL;

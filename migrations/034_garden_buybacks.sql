-- Buying seeds back from members (docs/project-spec.md, GAR-20): staff tell the holders of a pool, then refund what each
-- of them paid and end those stakes. The seeds are listed when the notice goes out, so nobody is refunded who was not told.
CREATE TABLE garden_buybacks (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  pool          ENUM('members','public','investors','owner','usdt') NOT NULL,
  status        ENUM('noticed','refunded','cancelled') NOT NULL DEFAULT 'noticed',
  reason        VARCHAR(500) NOT NULL,                -- why, and where the members agreed to it
  notice_title  VARCHAR(160) NOT NULL,
  notice_body   VARCHAR(1500) NOT NULL,
  created_by    BIGINT UNSIGNED NOT NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_by     BIGINT UNSIGNED NULL,                 -- who refunded or cancelled it
  closed_at     DATETIME NULL,
  KEY ix_garden_buybacks_status (status, id),
  CONSTRAINT fk_garden_buybacks_by FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT fk_garden_buybacks_closed FOREIGN KEY (closed_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per stake. `trees` and `amount` are what was really bought back, filled in by the refund: a member may have
-- taken seeds out themselves after the notice (all of them: the row stays without a refund).
CREATE TABLE garden_buyback_stakes (
  buyback_id       BIGINT UNSIGNED NOT NULL,
  stake_id         BIGINT UNSIGNED NOT NULL,
  user_id          BIGINT UNSIGNED NOT NULL,
  trees            INT UNSIGNED NULL,
  currency         ENUM('ALLI','USDT') NULL,
  amount           DECIMAL(38,18) NULL,
  ledger_entry_id  BIGINT UNSIGNED NULL,
  alli_entry_id    BIGINT UNSIGNED NULL,
  PRIMARY KEY (buyback_id, stake_id),
  KEY ix_garden_buyback_stakes_stake (stake_id),
  KEY ix_garden_buyback_stakes_user (user_id),
  CONSTRAINT fk_garden_buyback_stakes_buyback FOREIGN KEY (buyback_id) REFERENCES garden_buybacks(id),
  CONSTRAINT fk_garden_buyback_stakes_stake FOREIGN KEY (stake_id) REFERENCES garden_stakes(id),
  CONSTRAINT fk_garden_buyback_stakes_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_garden_buyback_stakes_ledger FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id),
  CONSTRAINT fk_garden_buyback_stakes_alli FOREIGN KEY (alli_entry_id) REFERENCES alli_entries(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import','transfer_in','transfer_out',
                   'garden_plant','garden_reward','garden_commission','garden_unstake','garden_buyback') NOT NULL;
ALTER TABLE alli_entries MODIFY kind
  ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_in','transfer_out',
       'garden_sellback','garden_commission','garden_stake','garden_unstake','garden_collect_fee','garden_buyback') NOT NULL;

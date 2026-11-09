-- Initial schema. All money columns are USDT with 18 decimals (BEP-20 USDT on BNB Chain).

CREATE TABLE users (
  id                     BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email                  VARCHAR(254) NOT NULL,
  -- Case-insensitive collation makes the UNIQUE index case-insensitive too:
  -- "Somchai" and "somchai" cannot both exist.
  username               VARCHAR(20) COLLATE utf8mb4_unicode_ci NULL,
  sponsor_id             BIGINT UNSIGNED NULL,
  role                   ENUM('user','support','admin','superadmin') NOT NULL DEFAULT 'user',
  membership_expires_at  DATETIME NULL,
  run_cycles             INT UNSIGNED NOT NULL DEFAULT 0,
  deposit_address        CHAR(42) NULL,
  totp_secret_enc        VARCHAR(255) NULL,
  totp_pending_enc       VARCHAR(255) NULL,
  legacy                 TINYINT(1) NOT NULL DEFAULT 0,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_email (email),
  UNIQUE KEY uq_users_username (username),
  UNIQUE KEY uq_users_deposit_address (deposit_address),
  KEY ix_users_sponsor (sponsor_id),
  CONSTRAINT fk_users_sponsor FOREIGN KEY (sponsor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE login_codes (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email        VARCHAR(254) NOT NULL,
  code_hash    CHAR(64) NOT NULL,
  attempts     INT UNSIGNED NOT NULL DEFAULT 0,
  expires_at   DATETIME NOT NULL,
  consumed_at  DATETIME NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_login_codes_email (email, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE sessions (
  token_hash   CHAR(64) PRIMARY KEY,
  user_id      BIGINT UNSIGNED NOT NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   DATETIME NOT NULL,
  KEY ix_sessions_user (user_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every admin change to prices/commissions creates a new row; nothing is edited in place.
-- Purchases record the version they used, so past commissions stay explainable.
CREATE TABLE config_versions (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  config       JSON NOT NULL,
  created_by   BIGINT UNSIGNED NULL,
  note         VARCHAR(500) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE balances (
  user_id    BIGINT UNSIGNED PRIMARY KEY,
  available  DECIMAL(38,18) NOT NULL DEFAULT 0,
  CONSTRAINT chk_balance_nonneg CHECK (available >= 0),
  CONSTRAINT fk_balances_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Append-only. SUM(amount) per user must always equal balances.available.
CREATE TABLE ledger_entries (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  amount      DECIMAL(38,18) NOT NULL,
  kind        ENUM('deposit','membership_purchase','commission','withdrawal','withdrawal_reversal','adjustment') NOT NULL,
  ref_type    VARCHAR(32) NULL,
  ref_id      BIGINT UNSIGNED NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ledger_user (user_id, id),
  CONSTRAINT fk_ledger_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE purchases (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id            BIGINT UNSIGNED NOT NULL,
  kind               ENUM('membership') NOT NULL,
  price              DECIMAL(38,18) NOT NULL,
  commission_total   DECIMAL(38,18) NOT NULL,
  config_version_id  BIGINT UNSIGNED NOT NULL,
  idempotency_key    VARCHAR(64) NULL,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_purchases_idem (user_id, idempotency_key),
  CONSTRAINT fk_purchases_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_purchases_config FOREIGN KEY (config_version_id) REFERENCES config_versions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE commissions (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  purchase_id     BIGINT UNSIGNED NOT NULL,
  beneficiary_id  BIGINT UNSIGNED NOT NULL,
  generation      TINYINT UNSIGNED NOT NULL,
  amount          DECIMAL(38,18) NOT NULL,
  rule            VARCHAR(64) NOT NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_commission_gen (purchase_id, generation),
  KEY ix_commissions_beneficiary (beneficiary_id, id),
  CONSTRAINT fk_commissions_purchase FOREIGN KEY (purchase_id) REFERENCES purchases(id),
  CONSTRAINT fk_commissions_beneficiary FOREIGN KEY (beneficiary_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE deposits (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  tx_hash       CHAR(66) NOT NULL,
  log_index     INT UNSIGNED NOT NULL,
  block_number  BIGINT UNSIGNED NOT NULL,
  from_address  CHAR(42) NOT NULL,
  amount        DECIMAL(38,18) NOT NULL,
  swept_at      DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_deposits_log (tx_hash, log_index),
  KEY ix_deposits_user (user_id, id),
  CONSTRAINT fk_deposits_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE worker_state (
  name        VARCHAR(64) PRIMARY KEY,
  value       VARCHAR(255) NOT NULL,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE treasury_challenges (
  nonce         CHAR(32) PRIMARY KEY,
  requested_by  BIGINT UNSIGNED NOT NULL,
  address       CHAR(42) NOT NULL,
  message       TEXT NOT NULL,
  expires_at    DATETIME NOT NULL,
  used_at       DATETIME NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Treasury history. The current treasury is the most recent row with status 'applied',
-- after promoting any 'pending' row whose effective_at has passed.
CREATE TABLE treasury_changes (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  address        CHAR(42) NOT NULL,
  status         ENUM('pending','applied','cancelled') NOT NULL,
  signature      TEXT NULL,
  message        TEXT NULL,
  requested_by   BIGINT UNSIGNED NULL,
  requested_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  effective_at   DATETIME NOT NULL,
  applied_at     DATETIME NULL,
  cancelled_by   BIGINT UNSIGNED NULL,
  cancelled_at   DATETIME NULL,
  KEY ix_treasury_status (status, effective_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE audit_log (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  actor_id    BIGINT UNSIGNED NULL,
  action      VARCHAR(64) NOT NULL,
  details     JSON NULL,
  ip          VARCHAR(64) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_audit_action (action, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Starting settings. Commission rates are 0 until the client sets them in the admin panel.
INSERT INTO config_versions (config, note) VALUES (
  JSON_OBJECT(
    'membershipPrice', '25',
    'membershipDays', 30,
    'runCyclesPerMembership', 1,
    'requireActiveMembership', TRUE,
    'commissionLevels', JSON_ARRAY(
      JSON_OBJECT('type','percent','value','0'),
      JSON_OBJECT('type','percent','value','0'),
      JSON_OBJECT('type','percent','value','0'),
      JSON_OBJECT('type','percent','value','0')
    )
  ),
  'Initial defaults'
);

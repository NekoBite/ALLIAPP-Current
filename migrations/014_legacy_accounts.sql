-- Old AURA RUN accounts: the archive read from the old admin panel, members' requests to bring their old progress
-- over, and the default sponsor for sign-ups without an invite link.
--
--   legacy_imports           one row per archive file staff uploaded (Old accounts → Import archive)
--   legacy_members           one row per old member, by email: the snapshot the archive holds. `profile` keeps the lists
--                            the old profile page showed (direct referrals, commissions earned, withdrawals, upgrades,
--                            recent transactions). claimed_user_id is the ALLI account it was moved to, once; UNIQUE, so
--                            one old account can never be moved to two new ones.
--   legacy_commissions       the old Commissions ledger, as history only. The money it paid is already inside each old
--                            member's USDT balance, which is what moves.
--   legacy_requests          a member's request to bring their old account over:
--                              email_match  their new email is the old account's email (verified by the sign-in code)
--                              manual       they used another (often non-existent) email on the old site; staff check
--                                           who they are and pick the old account from the archive
--                            status: open → needs_info (staff asked a question) → open (member answered) → approved
--                            (moved) or rejected.
--   legacy_request_messages  the conversation between the member and staff on a request
--   sponsor_changes          every change of a member's sponsor after sign-up: the default sponsor placing members who
--                            had none, and old accounts put back under their old sponsor. Sign-up itself is not listed.
--
--   users.sponsor_source     how the sponsor was set: invite (their link), default (no invite: the default sponsor),
--                            legacy (their old AURA RUN sponsor). NULL for accounts made before this migration.
--                            Only members with no sponsor or the default one are ever moved to an old sponsor, so a
--                            sponsor someone chose with their invite link is never replaced.
--   users.legacy_prompted_at the member has answered the "Were you an AURA RUN member?" step, so it is shown once.

CREATE TABLE legacy_imports (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  created_by    BIGINT UNSIGNED NULL,
  file_name     VARCHAR(200) NULL,
  source        VARCHAR(200) NULL,
  captured_at   DATETIME NULL,
  counts        JSON NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_legacy_imports_actor FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE legacy_members (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  email             VARCHAR(254) NOT NULL,
  aura_id           VARCHAR(40) NULL,
  tier              VARCHAR(16) NULL,
  status            VARCHAR(16) NULL,
  verified          TINYINT(1) NULL,
  registered_at     DATETIME NULL,
  alli_balance      DECIMAL(38,18) NULL,
  usdt_balance      DECIMAL(38,18) NULL,
  referral_earned   DECIMAL(38,18) NULL,
  commission_count  INT UNSIGNED NULL,
  quests_done       INT UNSIGNED NULL,
  stars_earned      INT UNSIGNED NULL,
  wallet            VARCHAR(64) NULL,
  sponsor_email     VARCHAR(254) NULL,
  direct_referrals  INT UNSIGNED NOT NULL DEFAULT 0,
  profile           JSON NULL,
  import_id         BIGINT UNSIGNED NULL,
  updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  claimed_user_id   BIGINT UNSIGNED NULL,
  claimed_at        DATETIME NULL,
  claim_request_id  BIGINT UNSIGNED NULL,
  UNIQUE KEY uq_legacy_members_email (email),
  UNIQUE KEY uq_legacy_members_claimed (claimed_user_id),
  KEY ix_legacy_members_wallet (wallet),
  KEY ix_legacy_members_sponsor (sponsor_email),
  KEY ix_legacy_members_aura (aura_id),
  CONSTRAINT fk_legacy_members_import FOREIGN KEY (import_id) REFERENCES legacy_imports(id),
  CONSTRAINT fk_legacy_members_user FOREIGN KEY (claimed_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE legacy_commissions (
  id                 BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  at                 DATETIME NULL,
  beneficiary_email  VARCHAR(254) NOT NULL,
  source_email       VARCHAR(254) NOT NULL,
  generation         TINYINT UNSIGNED NULL,
  percent            DECIMAL(9,4) NULL,
  amount             DECIMAL(38,18) NULL,
  status             VARCHAR(16) NULL,
  row_hash           CHAR(64) NOT NULL,
  import_id          BIGINT UNSIGNED NULL,
  UNIQUE KEY uq_legacy_commissions_row (row_hash),
  KEY ix_legacy_commissions_beneficiary (beneficiary_email),
  KEY ix_legacy_commissions_source (source_email),
  CONSTRAINT fk_legacy_commissions_import FOREIGN KEY (import_id) REFERENCES legacy_imports(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE legacy_requests (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id           BIGINT UNSIGNED NOT NULL,
  kind              ENUM('email_match','manual') NOT NULL,
  status            ENUM('open','needs_info','approved','rejected') NOT NULL DEFAULT 'open',
  old_email         VARCHAR(254) NULL,
  old_wallet        VARCHAR(64) NULL,
  old_sponsor       VARCHAR(254) NULL,
  contact           VARCHAR(200) NULL,
  details           TEXT NULL,
  legacy_member_id  BIGINT UNSIGNED NULL,
  applied           JSON NULL,
  decided_by        BIGINT UNSIGNED NULL,
  decided_at        DATETIME NULL,
  decision_note     VARCHAR(500) NULL,
  member_unread     TINYINT(1) NOT NULL DEFAULT 0,
  staff_unread      TINYINT(1) NOT NULL DEFAULT 1,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_legacy_requests_status (status, id),
  KEY ix_legacy_requests_user (user_id, id),
  CONSTRAINT fk_legacy_requests_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_legacy_requests_legacy FOREIGN KEY (legacy_member_id) REFERENCES legacy_members(id),
  CONSTRAINT fk_legacy_requests_staff FOREIGN KEY (decided_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE legacy_request_messages (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  request_id  BIGINT UNSIGNED NOT NULL,
  author      ENUM('member','staff','system') NOT NULL,
  staff_id    BIGINT UNSIGNED NULL,
  body        TEXT NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_legacy_messages_request (request_id, id),
  CONSTRAINT fk_legacy_messages_request FOREIGN KEY (request_id) REFERENCES legacy_requests(id),
  CONSTRAINT fk_legacy_messages_staff FOREIGN KEY (staff_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE sponsor_changes (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id          BIGINT UNSIGNED NOT NULL,
  from_sponsor_id  BIGINT UNSIGNED NULL,
  to_sponsor_id    BIGINT UNSIGNED NOT NULL,
  source           ENUM('default','legacy') NOT NULL,
  reason           VARCHAR(300) NULL,
  actor_id         BIGINT UNSIGNED NULL,
  legacy_member_id BIGINT UNSIGNED NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_sponsor_changes_user (user_id, id),
  CONSTRAINT fk_sponsor_changes_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_sponsor_changes_from FOREIGN KEY (from_sponsor_id) REFERENCES users(id),
  CONSTRAINT fk_sponsor_changes_to FOREIGN KEY (to_sponsor_id) REFERENCES users(id),
  CONSTRAINT fk_sponsor_changes_actor FOREIGN KEY (actor_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE users
  ADD COLUMN sponsor_source ENUM('invite','default','legacy') NULL AFTER sponsor_id,
  ADD COLUMN legacy_prompted_at DATETIME NULL AFTER onboarded_at;
UPDATE users SET sponsor_source = 'invite' WHERE sponsor_id IS NOT NULL;

-- What the old account brought over, in each balance's own history.
ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment','legacy_import') NOT NULL;
ALTER TABLE alli_entries MODIFY kind ENUM('swap','legacy_import') NOT NULL;

-- Settings (a new settings version, visible in the settings history):
--   defaultSponsor    username every sign-up without an invite link is placed under. '' = none (they have no sponsor).
--                     Set it in Settings, or with `npm run set-default-sponsor -- <username>`.
--   legacyAutoClaim   a member whose new email is an old account's email moves it over themselves, at once. Off: staff
--                     review every one. Either way an old account the old panel did not mark Verified waits for staff.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.defaultSponsor', '', '$.legacyAutoClaim', JSON_EXTRACT('true', '$')),
       'Default sponsor and old AURA RUN accounts (migration 014)'
  FROM config_versions ORDER BY id DESC LIMIT 1;

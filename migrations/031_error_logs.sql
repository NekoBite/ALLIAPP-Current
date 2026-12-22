-- Error log for the back office (System, Error Logs): what failed in the web server and the two workers.
-- One row per distinct problem, not per occurrence: a worker that fails every few seconds adds to the count of its row
-- instead of filling the table (services/errorLog.js). A resolved problem that happens again is open again.
CREATE TABLE error_logs (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  fingerprint    CHAR(64) NOT NULL,
  source         VARCHAR(16) NOT NULL,   -- web | deposits | payouts
  level          VARCHAR(8) NOT NULL,    -- error | warn
  context        VARCHAR(160) NOT NULL,  -- the request ("POST /api/me/buy") or the job ("deposit scan")
  message        VARCHAR(500) NOT NULL,
  detail         TEXT NULL,              -- stack trace of the latest occurrence
  user_id        BIGINT UNSIGNED NULL,   -- who was signed in at the latest occurrence
  occurrences    INT UNSIGNED NOT NULL DEFAULT 1,
  first_seen_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at    DATETIME NULL,
  resolved_by    BIGINT UNSIGNED NULL,
  UNIQUE KEY ux_error_logs_fingerprint (fingerprint),
  KEY ix_error_logs_seen (last_seen_at),
  KEY ix_error_logs_open (resolved_at, last_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

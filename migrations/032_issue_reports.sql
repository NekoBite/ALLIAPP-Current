-- Problems members report from a screen of the app (Report a problem), and what staff answered
-- (back office, Members, Issue reports; services/issues.js).
CREATE TABLE issue_reports (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id          BIGINT UNSIGNED NOT NULL,
  message          VARCHAR(2000) NOT NULL,
  screen           VARCHAR(200) NOT NULL,        -- the address of the screen they were on
  platform         VARCHAR(16) NOT NULL,         -- web | ios | android
  app_version      VARCHAR(30) NOT NULL DEFAULT '',
  device           VARCHAR(300) NOT NULL DEFAULT '',  -- browser or phone, from the app
  recent_errors    JSON NOT NULL,                -- what had just failed in their app
  screenshot       MEDIUMBLOB NULL,
  screenshot_type  VARCHAR(20) NULL,
  status           ENUM('new','investigating','resolved') NOT NULL DEFAULT 'new',
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_issue_reports_status (status, id),
  KEY ix_issue_reports_user (user_id, created_at),
  CONSTRAINT fk_issue_reports_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE issue_replies (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  report_id   BIGINT UNSIGNED NOT NULL,
  staff_id    BIGINT UNSIGNED NULL,
  body        VARCHAR(2000) NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_issue_replies_report (report_id, id),
  CONSTRAINT fk_issue_replies_report FOREIGN KEY (report_id) REFERENCES issue_reports(id),
  CONSTRAINT fk_issue_replies_staff FOREIGN KEY (staff_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

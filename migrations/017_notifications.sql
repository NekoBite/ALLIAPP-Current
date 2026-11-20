-- Notifications: in the app (the bell) and by email.
--
-- notifications   one row per member per notice: their team, commissions, deposits, withdrawals, their membership,
--                 their old AURA RUN account, and announcements staff send from the back office.
-- email_outbox    emails waiting to be sent. The web server sends them a few at a time, so a request never waits on
--                 the mail server and an announcement to every member goes out steadily. Sign-in codes do not wait
--                 here: they are sent at once.
-- broadcasts      announcements staff sent, to whom, and whether by email too.
-- users.email_notifications   the member's choice: emails about their team, commissions and announcements (on by
--                 default). Emails about their own money (deposits, withdrawals) and sign-in codes are always sent.
-- users.expiry_reminded_at    when the member was last reminded that their membership ends soon.

CREATE TABLE notifications (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id       BIGINT UNSIGNED NOT NULL,
  kind          VARCHAR(32) NOT NULL,
  title         VARCHAR(160) NOT NULL,
  body          VARCHAR(2000) NOT NULL,
  link          VARCHAR(255) NULL,
  broadcast_id  BIGINT UNSIGNED NULL,
  read_at       DATETIME NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_notifications_user (user_id, id),
  KEY ix_notifications_unread (user_id, read_at),
  CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE email_outbox (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NULL,
  to_email    VARCHAR(255) NOT NULL,
  subject     VARCHAR(200) NOT NULL,
  payload     JSON NOT NULL,          -- { title, body, link, cta, optional }: drawn as HTML when it is sent
  status      ENUM('pending','sending','sent','failed') NOT NULL DEFAULT 'pending',
  attempts    INT UNSIGNED NOT NULL DEFAULT 0,
  error       VARCHAR(500) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sent_at     DATETIME NULL,
  KEY ix_outbox_status (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE broadcasts (
  id              BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  title           VARCHAR(160) NOT NULL,
  body            VARCHAR(2000) NOT NULL,
  link            VARCHAR(255) NULL,
  audience        ENUM('all','active','inactive','member') NOT NULL,
  target_user_id  BIGINT UNSIGNED NULL,
  send_email      TINYINT(1) NOT NULL DEFAULT 0,
  recipients      INT UNSIGNED NOT NULL DEFAULT 0,
  emails          INT UNSIGNED NOT NULL DEFAULT 0,
  created_by      BIGINT UNSIGNED NULL,
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_broadcasts_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE users
  ADD COLUMN email_notifications TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN expiry_reminded_at DATETIME NULL;

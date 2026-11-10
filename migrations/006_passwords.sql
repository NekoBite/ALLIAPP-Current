-- Member passwords. The emailed code still proves ownership of the email (sign-up, "forgot password");
-- the password is what members sign in with afterwards.
--   password_hash    scrypt, self-describing ("scrypt$N$r$p$salt$hash"), so the cost can be raised later.
--                    NULL until the member has chosen one. Existing members are asked on their next code sign-in.
--   pw_failed_count  consecutive wrong passwords; the account locks briefly at the limit (see services/auth.js).
--   sessions.otp_at  set only when the session came from an emailed code. Changing an existing password
--                    needs a code from the last few minutes, so a stolen session cookie cannot do it alone.
ALTER TABLE users
  ADD COLUMN password_hash   VARCHAR(255) NULL,
  ADD COLUMN pw_failed_count INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN pw_locked_until DATETIME NULL;
ALTER TABLE sessions ADD COLUMN otp_at DATETIME NULL;

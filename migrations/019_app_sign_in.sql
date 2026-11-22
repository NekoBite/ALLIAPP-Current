-- Native app sign-in with Google. The app opens the Google flow in the phone's browser; the server's callback cannot
-- set a cookie the app would see, so it sends the app back to alli://auth with a one-time code instead. The app swaps
-- the code (plus the PKCE verifier it kept) for a session token at POST /api/auth/app/exchange.
--   code_hash  sha256 of the code; the code itself is never stored.
--   challenge  base64url sha256 of the app's verifier, so a code caught by another app on the phone is useless.
-- Rows are single use (deleted on exchange) and live two minutes.
CREATE TABLE app_sign_in_codes (
  code_hash   CHAR(64) PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  challenge   VARCHAR(64) NOT NULL,
  expires_at  DATETIME NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_app_sign_in_codes_user (user_id),
  CONSTRAINT fk_app_sign_in_codes_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

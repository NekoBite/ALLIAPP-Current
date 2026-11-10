-- Back-office two-factor authentication has been removed. Staff sign in with the emailed code only.
ALTER TABLE users DROP COLUMN totp_secret_enc, DROP COLUMN totp_pending_enc;
ALTER TABLE sessions DROP COLUMN mfa_verified_at;

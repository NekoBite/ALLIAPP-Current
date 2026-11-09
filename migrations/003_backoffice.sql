-- Back office: granular staff permissions, suspensions, and 2FA-verified admin sessions.

-- Permission keys an 'admin' holds (a 'superadmin' implicitly has all of them).
-- See src/services/staff.js for the list.
ALTER TABLE users
  ADD COLUMN permissions JSON NULL AFTER role,
  ADD COLUMN display_name VARCHAR(100) NULL AFTER permissions,
  ADD COLUMN suspended_at DATETIME NULL,
  ADD COLUMN suspended_reason VARCHAR(500) NULL;

-- Admin API calls need a session that passed a 2FA check, not just an email code.
ALTER TABLE sessions ADD COLUMN mfa_verified_at DATETIME NULL;

-- 'support' becomes an admin with read-only permissions.
UPDATE users SET role = 'admin', permissions = JSON_ARRAY('members.view', 'finance.view')
 WHERE role = 'support';
UPDATE users SET permissions = JSON_ARRAY(
  'members.view','members.manage','withdrawals.process','finance.view',
  'commission.edit','settings.edit','wallet.view','audit.view')
 WHERE role = 'admin' AND permissions IS NULL;
ALTER TABLE users MODIFY role ENUM('user','admin','superadmin') NOT NULL DEFAULT 'user';

CREATE INDEX ix_users_created ON users (created_at);
CREATE INDEX ix_purchases_created ON purchases (created_at);
CREATE INDEX ix_commissions_created ON commissions (created_at);
CREATE INDEX ix_withdrawals_created ON withdrawals (created_at);
CREATE INDEX ix_audit_created ON audit_log (created_at);

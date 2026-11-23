-- Old AURA RUN accounts: a member's own same-email move now happens at once even when the old panel did not mark the
-- account Verified (the sign-in code proved the email all the same). Staff no longer review those.
--   legacyAutoClaimUnverified   on: unverified same-email accounts move at once too. Off: they wait for staff.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.legacyAutoClaimUnverified', JSON_EXTRACT('true', '$')),
       'Old AURA RUN accounts: same-email moves no longer wait for Verified (migration 020)'
  FROM config_versions ORDER BY id DESC LIMIT 1;

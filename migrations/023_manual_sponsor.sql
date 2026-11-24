-- A member's sponsor set by hand (`npm run set-sponsor`, on the server), for the one-off corrections staff are asked for.
--
--   users.sponsor_source        gains 'manual'. A sponsor set this way is never replaced by the default sponsor's
--                               placement or by moving an old AURA RUN account over: only another manual change moves it.
--   sponsor_changes.source      gains 'manual', so the member's page in the back office lists the change with its reason.
ALTER TABLE users MODIFY COLUMN sponsor_source ENUM('invite','default','legacy','manual') NULL;
ALTER TABLE sponsor_changes MODIFY COLUMN source ENUM('default','legacy','manual') NOT NULL;

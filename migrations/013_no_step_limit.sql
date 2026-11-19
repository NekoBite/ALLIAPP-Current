-- No limit on the steps a run is credited per minute (maxStepsPerMinute 0): every step the app counts is paid.
-- The client prefers the game easy to win over stopping a little cheating. Staff can set a limit again on
-- Quests & Rewards (Step counting).
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config, '$.maxStepsPerMinute', 0),
       'Step counting: no per-minute limit, every counted step is paid'
  FROM config_versions ORDER BY id DESC LIMIT 1;

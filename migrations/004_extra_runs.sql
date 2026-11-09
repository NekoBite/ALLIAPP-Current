-- Extra run cycles bought on top of a membership (the vendor's "Extra Runs Add-on"),
-- so revenue covers every product sold, not only memberships.

ALTER TABLE purchases
  MODIFY kind ENUM('membership','extra_runs') NOT NULL,
  ADD COLUMN quantity INT UNSIGNED NOT NULL DEFAULT 1 AFTER kind,
  ADD COLUMN run_cycles_granted INT UNSIGNED NOT NULL DEFAULT 0 AFTER quantity;

ALTER TABLE ledger_entries
  MODIFY kind ENUM('deposit','membership_purchase','extra_runs_purchase','commission','withdrawal',
                   'withdrawal_reversal','adjustment') NOT NULL;

-- Client decision (2026-11-09): keep the previous back office's values.
--   * Silver membership grants 30 run cycles per renewal (was 1 here).
--   * Extra runs cost 0.8333333 USDT each (25 USDT / 30), at most 300 per member per month,
--     and pay commission like a membership does.
INSERT INTO config_versions (config, note)
SELECT JSON_SET(config,
         '$.runCyclesPerMembership', 30,
         '$.extraRunPrice', '0.8333333',
         '$.extraRunMaxPerMonth', 300,
         '$.extraRunCommission', TRUE),
       'Match previous back office: 30 run cycles per membership; extra runs 0.8333333 USDT, max 300/month'
  FROM config_versions ORDER BY id DESC LIMIT 1;

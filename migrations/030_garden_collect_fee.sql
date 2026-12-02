-- Garden: the ALLI fee for collecting every tree's fruit in one tap (gardenCollectAllFeeAlli), charged from the member's
-- in-app ALLI balance with its own history kind. Picking up one tree at a time stays free.
ALTER TABLE alli_entries MODIFY kind
  ENUM('swap','legacy_import','withdrawal','withdrawal_reversal','deposit','transfer_in','transfer_out',
       'garden_sellback','garden_commission','garden_stake','garden_unstake','garden_collect_fee') NOT NULL;
ALTER TABLE garden_picks ADD COLUMN fee_alli DECIMAL(38,18) NOT NULL DEFAULT 0 AFTER sales;

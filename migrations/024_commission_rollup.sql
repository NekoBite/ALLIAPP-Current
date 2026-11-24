-- Commission rollup. With the setting rollupCommission on, the share of a sponsor who is not an active member is not kept
-- by the platform: it rolls up to the nearest upline above them who is active, and is paid to them on top of their own
-- generation's share (services/purchase.js).
--
--   commissions.generation       stays the generation the share belongs to (a rolled-up Gen 1 share is generation 1),
--                                so (purchase_id, generation) is still unique: the lapsed sponsor has no row of their own.
--   commissions.rolled_from_id   the lapsed sponsor whose share this was; NULL for an ordinary commission.
--   commissions.ledger_entry_id  the ledger row that credited it, so a member who gets two commissions from one purchase
--                                (their own and a rolled-up one) sees each of them once in their history.
ALTER TABLE commissions
  ADD COLUMN rolled_from_id BIGINT UNSIGNED NULL AFTER rule,
  ADD COLUMN ledger_entry_id BIGINT UNSIGNED NULL AFTER rolled_from_id,
  ADD CONSTRAINT fk_commissions_rolled_from FOREIGN KEY (rolled_from_id) REFERENCES users(id);

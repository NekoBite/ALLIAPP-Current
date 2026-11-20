-- Two wallets, as on the old AURA RUN system (the client's request):
--
--   HOT WALLET  its key is on the server (.env.payout, PAYOUT_PRIVATE_KEY), read only by the treasury worker
--               (allirun-payouts). It pays withdrawals, pays the BNB gas for everything, and receives swept deposits.
--   TREASURY    watch-only: the client's own wallet. Only its address is stored (treasury_changes, unchanged); no key.
--               Staff move what the hot wallet does not need to it from the back office ("Move to treasury").
--
-- A move to the treasury is a transaction the worker signs from the hot wallet, like a withdrawal: saved before it is
-- broadcast, re-broadcast as is after a crash, and never at the same time as a withdrawal or a gas transfer (one nonce
-- at a time). It can only go to the current treasury address, which needs a signature from the new wallet and a waiting
-- period to change.

CREATE TABLE hot_wallet_transfers (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  token         ENUM('USDT','BNB','ALLI') NOT NULL,
  amount        DECIMAL(38,18) NOT NULL,
  to_address    CHAR(42) NOT NULL,
  status        ENUM('approved','sending','sent','failed','cancelled') NOT NULL DEFAULT 'approved',
  requested_by  BIGINT UNSIGNED NULL,
  raw_tx        TEXT NULL,
  tx_hash       CHAR(66) NULL,
  tx_nonce      BIGINT UNSIGNED NULL,
  block_number  BIGINT UNSIGNED NULL,
  error         VARCHAR(1000) NULL,
  created_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sent_at       DATETIME NULL,
  KEY ix_hwt_status (status, id),
  CONSTRAINT fk_hwt_user FOREIGN KEY (requested_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

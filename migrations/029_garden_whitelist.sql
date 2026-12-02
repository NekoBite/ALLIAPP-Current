-- Garden whitelists: who may stake in a pool when the pool is set to whitelist only (pool 1, the client's OTC stakers,
-- at launch). Staff add and remove members in the back office; every change is audited. Staff can also give a member
-- seeds in any pool directly (garden_stakes with source 'staff_otc'), whitelisted or not.
CREATE TABLE garden_whitelist (
  pool        ENUM('members','public','investors','owner','usdt') NOT NULL,
  user_id     BIGINT UNSIGNED NOT NULL,
  note        VARCHAR(200) NULL,
  added_by    BIGINT UNSIGNED NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (pool, user_id),
  KEY ix_garden_whitelist_user (user_id),
  CONSTRAINT fk_garden_whitelist_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_garden_whitelist_staff FOREIGN KEY (added_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

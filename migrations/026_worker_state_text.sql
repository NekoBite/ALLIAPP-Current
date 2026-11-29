-- worker_state.value held at most 255 characters. The deposit watcher's status with an error in it is longer, and the
-- deposit check (deposits.reconcile) lists addresses, so those could not be saved, and the back office could not show
-- why the watcher was failing. TEXT holds them.
ALTER TABLE worker_state MODIFY COLUMN value TEXT NOT NULL;

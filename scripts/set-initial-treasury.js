// Usage (on the server, once, before launch): npm run set-initial-treasury -- 0xYourTreasuryAddress
// Later changes go through the admin panel (superadmin + 2FA + wallet signature + waiting period).
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { setInitialTreasury } from '../src/services/treasury.js';

const address = process.argv[2];
if (!address) { console.error('Usage: npm run set-initial-treasury -- <0x address>'); process.exit(1); }

const db = createPool(loadConfig().db);
try {
  console.log(`Treasury set to ${await setInitialTreasury(db, address)}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

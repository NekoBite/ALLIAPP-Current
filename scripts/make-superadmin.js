// Usage (on the server): npm run make-superadmin -- someone@example.com
// The person must have signed in once so their account exists.
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { audit } from '../src/services/audit.js';

const email = (process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: npm run make-superadmin -- <email>'); process.exit(1); }

const db = createPool(loadConfig().db);
const [res] = await db.query("UPDATE users SET role = 'superadmin' WHERE email = ?", [email]);
if (res.affectedRows === 0) {
  console.error(`No user with email ${email}. Sign in on the site once first, then re-run.`);
  process.exitCode = 1;
} else {
  await audit(db, { action: 'user.role', details: { email, role: 'superadmin', via: 'cli' } });
  console.log(`${email} is now a superadmin.`);
}
await db.end();

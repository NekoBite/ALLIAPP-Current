// Usage (on the server):
//   npm run set-default-sponsor -- <username>                 sign-ups without an invite link go under <username>
//   npm run set-default-sponsor -- <username> --place-existing  …and members who have no sponsor now go under them too
//   npm run set-default-sponsor -- --show                      who it is now, and how many members have no sponsor
// The same can be done in the back office: Settings → Default sponsor, and Members → "Place under default sponsor".
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { currentSettings, saveSettings } from '../src/services/settings.js';
import { findUserByUsername } from '../src/services/users.js';
import { placeUnsponsored, sponsorOverview } from '../src/services/sponsor.js';

const args = process.argv.slice(2);
const username = args.find((a) => !a.startsWith('--'));
const db = createPool(loadConfig().db);
const ctx = { db, cfg: loadConfig(), log: console };
try {
  if (!username && !args.includes('--show')) {
    console.error('Usage: npm run set-default-sponsor -- <username> [--place-existing]   or   -- --show');
    process.exitCode = 1;
  } else {
    if (username) {
      const user = await findUserByUsername(db, username);
      if (!user) throw new Error(`No member has the username ${username}. They need to sign in and choose it first.`);
      const { config } = await currentSettings(db);
      if (config.defaultSponsor !== user.username) {
        await saveSettings(db, { config: { ...config, defaultSponsor: user.username }, actorId: null, note: `Default sponsor: ${user.username} (command line)` });
      }
      console.log(`Default sponsor: ${user.username} (${user.email}). Sign-ups without an invite link go under them.`);
      if (args.includes('--place-existing')) {
        const r = await placeUnsponsored(ctx, null, { reason: 'No sponsor: placed under the default sponsor (command line)' });
        console.log(`Placed ${r.moved} of ${r.count} members who had no sponsor under ${r.sponsor}.`);
      }
    }
    console.log(await sponsorOverview(db));
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

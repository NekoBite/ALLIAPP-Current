// Change ONE member's sponsor, by hand. Run it on the server:
//
//   npm run set-sponsor -- <member> <new sponsor>                    shows what would change; changes nothing
//   npm run set-sponsor -- <member> <new sponsor> --reason "why" --yes   does it
//
// <member> and <new sponsor> are each a username (as chosen in the app, with or without the @) or an email.
//
// - The member's whole team stays under them and moves with them: only this one member's sponsor changes.
// - Commission already paid stays where it was paid. The member's later purchases pay the new upline.
// - A sponsor set this way is never replaced by the default sponsor's placement or by moving an old AURA RUN account.
// - Refuses a loop (the new sponsor is in the member's own team), the same person, and a member already under that sponsor.
// - Recorded in the member's "Sponsor changes" in the back office and in Admin Logs (members.sponsor_changed).
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { changeSponsor } from '../src/services/sponsor.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const reasonAt = args.indexOf('--reason');
const reason = reasonAt >= 0 ? args[reasonAt + 1] : null;
const positional = args.filter((a, i) => !a.startsWith('--') && !(reasonAt >= 0 && i === reasonAt + 1));
const [member, sponsor] = positional;

if (!member || !sponsor || (reasonAt >= 0 && !reason)) {
  console.error('Usage: npm run set-sponsor -- <member> <new sponsor> [--reason "why"] [--yes]');
  console.error('  <member> and <new sponsor> are a username or an email. Without --yes it only shows what would change.');
  process.exit(1);
}

const name = (u) => (u ? `${u.username ? `@${u.username}` : '(no username yet)'} <${u.email}>` : 'nobody');
const cfg = loadConfig();
const db = createPool(cfg.db);
try {
  const apply = flag('--yes');
  const r = await changeSponsor({ db, cfg }, { member, sponsor, reason, apply });
  console.log(`Member:       ${name(r.member)}`);
  console.log(`Sponsor now:  ${name(r.from)}`);
  console.log(`New sponsor:  ${name(r.to)}`);
  console.log(`Their team:   ${r.team} member${r.team === 1 ? '' : 's'} stay under them and move with them`);
  const chain = (list) => (list.length ? list.map((u, i) => `Gen ${i + 1} ${u.username ? `@${u.username}` : u.email}`).join(' → ') : 'nobody');
  console.log(`Earns from their purchases, before: ${chain(r.uplineBefore)}`);
  console.log(`Earns from their purchases, ${apply ? 'now   ' : 'after '}: ${chain(r.uplineAfter)}`);
  for (const w of r.warnings) console.log(`Note: ${w}`);
  if (apply) {
    console.log('\nDone. It is in the member\'s "Sponsor changes" in the back office and in Admin Logs.');
  } else {
    console.log('\nNothing changed. To do it, run the same command again with --yes (and --reason "why").');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

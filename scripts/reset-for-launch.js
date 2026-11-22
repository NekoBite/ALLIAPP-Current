// Deletes every member account before launch, keeping all staff accounts and the member emails given.
// Run on the server, after a database backup:
//
//   npm run reset-for-launch -- --keep first@example.com --keep second@example.com             (dry run: shows what it would do)
//   npm run reset-for-launch -- --keep first@example.com --keep second@example.com --confirm   (does it)
//
// It refuses to delete members who still hold USDT or ALLI, have a withdrawal in flight or a deposit never swept;
// add --force to delete them anyway. See src/services/reset.js for exactly what goes and what stays.
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { resetForLaunch } from '../src/services/reset.js';

const { values } = parseArgs({
  options: { keep: { type: 'string', multiple: true, default: [] }, confirm: { type: 'boolean', default: false }, force: { type: 'boolean', default: false } },
});

const db = createPool(loadConfig().db);
try {
  const r = await resetForLaunch(db, { keepEmails: values.keep, confirm: values.confirm, force: values.force });
  console.log(r.dryRun ? '\nDRY RUN: nothing was changed. Add --confirm to do it.\n' : '\nDONE.\n');
  console.log('Kept:');
  for (const k of r.kept) console.log(`  ${k.email} (${k.role})`);
  if (r.missingKeepEmails.length) console.log(`\nNot found (no such account): ${r.missingKeepEmails.join(', ')}`);
  console.log(`\nMember accounts ${r.dryRun ? 'to delete' : 'deleted'}: ${r.deleteUsers}`);
  if (r.blocked.length) {
    console.log(`\n${r.blocked.length} of them still hold money or have money on its way${values.force ? ' (deleted anyway: --force)' : ' (--confirm refuses these without --force)'}:`);
    for (const b of r.blocked) console.log(`  ${b.email}: ${b.usdt} USDT, ${b.alli} ALLI, ${b.openWithdrawals} open withdrawals, ${b.unsweptDeposits} unswept deposits`);
  }
  if (r.keptCommissionFromDeleted.rows) {
    console.log(`\nKept accounts earned ${r.keptCommissionFromDeleted.usdt} USDT commission (${r.keptCommissionFromDeleted.rows} rows) from deleted members' purchases.`);
    console.log('Those commission rows go; the kept accounts\' balances and ledgers do not change.');
  }
  console.log('\nRows by table:');
  for (const [k, v] of Object.entries(r.rows)) if (v) console.log(`  ${k}: ${v}`);
} catch (err) {
  console.error(`\nNothing was changed: ${err.message}`);
  if (err.report?.blocked?.length) for (const b of err.report.blocked) console.error(`  ${b.email}: ${b.usdt} USDT, ${b.alli} ALLI, ${b.openWithdrawals} open withdrawals, ${b.unsweptDeposits} unswept deposits`);
  process.exitCode = 1;
} finally {
  await db.end();
}

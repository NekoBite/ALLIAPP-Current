// Corrects a past purchase's commission so uplines take the place of a sponsor who had no active membership (what "Roll up
// commission" does for new purchases): the first active upline is paid the Gen 1 rate, the next the Gen 2 rate, and so on.
// Whoever was paid more than that has the difference taken back (a cancelled commission), whoever was paid less is paid the
// difference. One-off, run on the server:
//
//   npm run rollup-purchase -- --buyer Night88              lists that member's purchases (find the id). Only lists.
//   npm run rollup-purchase -- --purchase 9                 shows what it would change, changes nothing
//   npm run rollup-purchase -- --purchase 9 --confirm       does it (balances, history, notices, audit log)
//
// Safe to run twice: once a purchase is right it finds nothing to change.
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { fixPurchaseCommissions, purchasesOf } from '../src/services/commissionFix.js';

const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const confirm = args.includes('--confirm');
const buyer = val('--buyer');
const purchase = Number(val('--purchase'));
if (!buyer && !Number.isInteger(purchase)) {
  console.error('Usage: npm run rollup-purchase -- --buyer USERNAME   or   --purchase ID [--confirm]');
  process.exit(1);
}
const db = createPool(loadConfig().db);
try {
  if (buyer) {
    if (confirm) console.log('--confirm does nothing with --buyer: it only lists. Use --purchase ID --confirm.');
    const rows = await purchasesOf(db, buyer);
    if (!rows.length) console.log(`No purchases by ${buyer}.`);
    for (const r of rows) console.log(`#${r.id}  ${r.kind}  ${r.price} USDT  ${new Date(r.created_at).toISOString()}`);
  } else {
    const r = await fixPurchaseCommissions(db, { purchaseId: purchase, confirm });
    console.log(`Purchase #${r.purchase.id}: ${r.purchase.buyer}, ${r.purchase.kind}, ${r.purchase.price} USDT.`);
    if (!r.plan.length) console.log('Nothing to change: the commission on this purchase is right.');
    for (const s of r.plan) {
      const what = s.action === 'cancel'
        ? `cancel the Gen ${s.generation} commission of ${s.amount} USDT paid to ${s.member} (taken back from their balance)`
        : `pay ${s.member} ${s.amount} USDT more (Gen ${s.generation})`;
      console.log(confirm ? (s.done ? `Done: ${what}` : `Not done: ${what}`) : `Would ${what}`);
    }
    for (const u of r.unchecked) console.log(`Left alone: ${u.levels} level(s) ${u.note}.`);
    if (!confirm && r.plan.length) console.log('\nDry run: nothing changed. Run again with --confirm to do it.');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

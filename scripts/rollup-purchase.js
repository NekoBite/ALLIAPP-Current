// Pays the commission shares a past purchase skipped because a sponsor had no active membership, to the nearest upline
// above them who was paid on it (what "Roll up commission" does for new purchases). One-off correction, run on the server:
//
//   npm run rollup-purchase -- --buyer Night88              lists that member's purchases (find the id)
//   npm run rollup-purchase -- --purchase 42                shows what it would pay, changes nothing
//   npm run rollup-purchase -- --purchase 42 --confirm      pays it (balance, history, notice, audit log)
//
// Safe to run twice: a share that already has a commission row is never paid again.
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { rollupPurchaseShares, purchasesOf } from '../src/services/commissionFix.js';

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
    const rows = await purchasesOf(db, buyer);
    if (!rows.length) console.log(`No purchases by ${buyer}.`);
    for (const r of rows) console.log(`#${r.id}  ${r.kind}  ${r.price} USDT  ${new Date(r.created_at).toISOString()}`);
  } else {
    const r = await rollupPurchaseShares(db, { purchaseId: purchase, confirm });
    console.log(`Purchase #${r.purchase.id}: ${r.purchase.buyer}, ${r.purchase.kind}, ${r.purchase.price} USDT.`);
    if (!r.plan.length) console.log('Nothing skipped that can be rolled up.');
    for (const s of r.plan) {
      const what = `Gen ${s.generation} share (${s.rule}) of ${s.from}: ${s.amount} USDT to ${s.to}`;
      console.log(confirm ? (s.credited ? `Paid ${what}` : `Not paid ${what}`) : `Would pay ${what}`);
    }
    for (const u of r.unresolved) console.log(`Left alone: Gen ${u.generation} (${u.from}, ${u.amount} USDT): nobody paid above them, so who was active then is unknown.`);
    if (!confirm && r.plan.length) console.log('\nDry run: nothing changed. Run again with --confirm to pay it.');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

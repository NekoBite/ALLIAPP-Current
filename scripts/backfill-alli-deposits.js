// Finds ALLI that members sent to their deposit addresses before the deposit watcher looked for ALLI, and credits it.
// Run on the server, from the app folder:
//
//   npm run backfill-alli -- --from-block 12345678             shows what it would credit, changes nothing
//   npm run backfill-alli -- --from-block 12345678 --confirm   credits it
//   optional: --to-block N   (default: the newest confirmed block)
//
// --from-block is a block at or before the first ALLI deposit (the first member's sign-up date, or the block of
// the earliest ALLI transaction on BscScan). A deposit already recorded is skipped, so it is safe to run twice and
// alongside the watcher. Credited ALLI is added to the member's ALLI balance and is then swept into the hot wallet.
import { JsonRpcProvider } from 'ethers';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { backfillAlliDeposits } from '../src/services/deposits.js';

const args = process.argv.slice(2);
const val = (flag) => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) : null; };
const fromBlock = val('--from-block');
const toBlock = val('--to-block');
const confirm = args.includes('--confirm');
if (!Number.isInteger(fromBlock) || fromBlock < 0) {
  console.error('Usage: npm run backfill-alli -- --from-block N [--to-block N] [--confirm]');
  process.exit(1);
}
const cfg = loadConfig();
if (!cfg.chain.rpcUrl) { console.error('BSC_RPC_URL is not set in .env.'); process.exit(1); }
const db = createPool(cfg.db);
const provider = new JsonRpcProvider(cfg.chain.rpcUrl, cfg.chain.chainId, { staticNetwork: true });
try {
  const r = await backfillAlliDeposits({ db, provider, chain: cfg.chain, fromBlock, toBlock, confirm });
  console.log(`Scanned blocks ${r.from} to ${r.to}.`);
  if (!r.found.length) console.log('No ALLI was sent to a member deposit address in that range.');
  for (const f of r.found) {
    const what = `${f.amount} ALLI from ${f.from} to ${f.email} (tx ${f.txHash}, block ${f.blockNumber})`;
    if (f.alreadyCredited) console.log(`Already recorded: ${what}`);
    else console.log(confirm ? (f.credited ? `Credited ${what}` : `Not credited: ${what}`) : `Would credit ${what}`);
  }
  if (!confirm && r.found.some((f) => !f.alreadyCredited)) console.log('\nDry run: nothing changed. Run again with --confirm to credit them.');
} catch (err) {
  console.error(err.shortMessage || err.message);
  process.exitCode = 1;
} finally {
  await db.end();
  provider.destroy();
}

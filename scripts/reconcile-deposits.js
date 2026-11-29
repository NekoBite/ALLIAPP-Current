// The deposit check, run now instead of waiting for the deposit watcher's next one (it runs every 10 minutes).
// Compares every member's deposit address on the chain (USDT and ALLI) with what was credited, reads the history of any
// address that holds more, and credits the deposits that were missed. Run on the server, from the app folder:
//
//   npm run reconcile-deposits              shows what it would credit and what it cannot explain; changes nothing
//   npm run reconcile-deposits -- --confirm  credits the missed deposits
//
// Safe to run twice and while the watcher runs: a deposit is credited once per transaction and log.
import { JsonRpcProvider } from 'ethers';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { reconcileDeposits } from '../src/services/reconcile.js';

const confirm = process.argv.includes('--confirm');
const cfg = loadConfig();
if (!cfg.chain.rpcUrl) { console.error('BSC_RPC_URL is not set in .env.'); process.exit(1); }
const db = createPool(cfg.db);
const provider = new JsonRpcProvider(cfg.chain.rpcUrl, cfg.chain.chainId, { staticNetwork: true });
try {
  const r = await reconcileDeposits({ db, provider, chain: cfg.chain, confirm, log: { info() {}, error: console.error } });
  console.log(`Checked ${r.checked} deposit addresses (${r.tokens.join(' and ')}).`);
  const who = (x) => (x.username ? `@${x.username}` : x.email);
  if (r.credited.length) {
    console.log(`\n${confirm ? 'Credited' : 'Would credit'} ${r.credited.length} missed deposit(s):`);
    for (const x of r.credited) console.log(`  ${who(x)}  ${x.amount} ${x.token}  block ${x.blockNumber}  ${x.txHash}`);
  } else console.log('\nNo missed deposits.');
  if (r.unexplained.length) {
    console.log(`\n${r.unexplained.length} address(es) hold more than ${confirm ? 'was' : 'would be'} credited, and no transfer explains it:`);
    for (const x of r.unexplained) console.log(`  ${who(x)}  ${x.address}  ${x.onChain} ${x.token} on chain, ${x.credited} credited`);
  }
  if (!confirm && r.credited.length) console.log('\nNothing changed. Run again with --confirm to credit them.');
} catch (err) {
  console.error(err.shortMessage || err.message);
  process.exitCode = 1;
} finally {
  await db.end();
}

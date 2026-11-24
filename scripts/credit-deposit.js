// Credits one USDT or ALLI deposit by its transaction hash, without waiting for the deposit watcher to reach its block.
// Use it when the watcher is far behind (for example catching up on an RPC plan that allows only a few blocks per
// eth_getLogs) and a member is waiting. Run on the server, from the app folder:
//
//   npm run credit-deposit -- 0xTRANSACTION_HASH             shows what it would credit, changes nothing
//   npm run credit-deposit -- 0xTRANSACTION_HASH --confirm   credits it
//
// Safe to run twice and while the watcher runs: a deposit is credited once per transaction and log, so the watcher
// skips it when it gets there. Only USDT or ALLI sent to a member's deposit address counts.
import { JsonRpcProvider } from 'ethers';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { creditDepositTx } from '../src/services/deposits.js';

const args = process.argv.slice(2);
const txHash = args.find((a) => a.startsWith('0x'));
const confirm = args.includes('--confirm');
if (!txHash) {
  console.error('Usage: npm run credit-deposit -- 0xTRANSACTION_HASH [--confirm]');
  process.exit(1);
}

const cfg = loadConfig();
if (!cfg.chain.rpcUrl) {
  console.error('BSC_RPC_URL is not set in .env.');
  process.exit(1);
}
const db = createPool(cfg.db);
const provider = new JsonRpcProvider(cfg.chain.rpcUrl, cfg.chain.chainId, { staticNetwork: true });
try {
  const r = await creditDepositTx({ db, provider, chain: cfg.chain, txHash, confirm });
  console.log(`Block ${r.blockNumber}, ${r.confirmations} confirmations.`);
  if (!r.transfers.length) {
    console.log('No USDT or ALLI in this transaction went to a member deposit address. Nothing to credit.');
  }
  for (const t of r.transfers) {
    const what = `${t.amount} ${t.token} from ${t.from} to ${t.to} (${t.email})`;
    if (!confirm) console.log(`Would credit ${what}`);
    else console.log(t.credited ? `Credited ${what}` : `Already credited earlier: ${what}`);
  }
  if (!confirm && r.transfers.length) console.log('\nDry run: nothing changed. Run again with --confirm to credit it.');
} catch (err) {
  console.error(err.shortMessage || err.message);
  process.exitCode = 1;
} finally {
  await db.end();
  provider.destroy();
}

// Long-running deposit watcher. Run it as its own process (PM2), separate from the web server.
import { JsonRpcProvider } from 'ethers';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { scanDeposits } from '../services/deposits.js';

const cfg = loadConfig();
if (!cfg.chain.rpcUrl) {
  console.error('BSC_RPC_URL is not set. Use a provider that allows eth_getLogs (e.g. NodeReal, Ankr, QuickNode).');
  process.exit(1);
}

const db = createPool(cfg.db);
const provider = new JsonRpcProvider(cfg.chain.rpcUrl, cfg.chain.chainId, { staticNetwork: true });
const INTERVAL_MS = Number(process.env.DEPOSIT_POLL_MS || 15_000);
let stopping = false;

async function loop() {
  while (!stopping) {
    try {
      const r = await scanDeposits({ db, provider, chain: cfg.chain });
      if (r) console.log(`scanned ${r.from}-${r.to}, credited ${r.credited}`);
    } catch (err) {
      // A provider that refuses eth_getLogs outright gets one clear line, not a stack trace every 15 seconds.
      if (err?.code === 'RPC_REFUSES_GETLOGS') console.error(`deposit scan failed; will retry. ${err.message}`);
      else console.error('deposit scan failed; will retry', err);
    }
    await new Promise((res) => setTimeout(res, INTERVAL_MS));
  }
  await db.end();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
loop();

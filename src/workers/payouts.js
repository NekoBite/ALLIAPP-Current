// Long-running payout worker: sends approved withdrawals from the payout hot wallet.
// Run it as its own PM2 process with PAYOUT_PRIVATE_KEY in ITS environment only (not the web app's).
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { createMailer } from '../lib/mailer.js';
import { createPayoutWallet } from '../lib/payout.js';
import { processNextPayout } from '../services/payouts.js';
import { toUnits } from '../lib/money.js';

const cfg = loadConfig();
const key = process.env.PAYOUT_PRIVATE_KEY;
if (!cfg.chain.rpcUrl || !key) {
  console.error('BSC_RPC_URL and PAYOUT_PRIVATE_KEY must be set for the payout worker.');
  process.exit(1);
}

const db = createPool(cfg.db);
const ctx = { cfg, db, mailer: createMailer(cfg.smtp, console), log: console };
const payout = createPayoutWallet({
  rpcUrl: cfg.chain.rpcUrl, privateKey: key, usdtAddress: cfg.chain.usdtAddress, chainId: cfg.chain.chainId,
});
const opts = {
  confirmations: Number(process.env.PAYOUT_CONFIRMATIONS || 3),
  minNative: toUnits(process.env.PAYOUT_MIN_BNB || '0.005'),
};
const IDLE_MS = Number(process.env.PAYOUT_POLL_MS || 10_000);
let stopping = false;

console.log(`payout worker started for ${payout.address}`);

async function loop() {
  while (!stopping) {
    let wait = IDLE_MS;
    try {
      const r = await processNextPayout(ctx, payout, opts);
      if (r.action !== 'idle') console.log(JSON.stringify(r));
      // Keep going quickly while there is work; back off when idle, waiting or out of funds.
      if (['sent', 'failed', 'dropped', 'broadcast', 'skipped'].includes(r.action)) wait = 1_000;
      if (['confirming', 'waiting'].includes(r.action)) wait = 3_000;
    } catch (err) {
      console.error('payout step failed; will retry', err);
    }
    await new Promise((res) => setTimeout(res, wait));
  }
  await db.end();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
loop();

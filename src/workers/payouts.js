// The treasury worker (PM2 name allirun-payouts, `npm run worker:payouts`): the only process that holds the treasury's
// private key. The treasury is the gas tank: this worker pays approved withdrawals from it, and sweeps members' deposits
// into it, sending each deposit address the BNB it needs for gas first. One process, so the treasury's nonces never clash.
//
// .env.payout (chmod 600, read by this worker only):
//   PAYOUT_PRIVATE_KEY   the treasury's private key. Must be the key of the treasury address set in the back office.
//   DEPOSIT_MNEMONIC     the deposit seed phrase that DEPOSIT_XPUB was made from. Without it, sweeping is off.
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { createMailer } from '../lib/mailer.js';
import { createPayoutWallet } from '../lib/payout.js';
import { createSweepChain, seedMatchesXpub } from '../lib/sweep.js';
import { processNextPayout } from '../services/payouts.js';
import { processNextSweep } from '../services/sweeps.js';
import { currentTreasury } from '../services/treasury.js';
import { toUnits } from '../lib/money.js';

const cfg = loadConfig();
const key = process.env.PAYOUT_PRIVATE_KEY || process.env.TREASURY_PRIVATE_KEY;
if (!cfg.chain.rpcUrl || !key) {
  console.error('BSC_RPC_URL and PAYOUT_PRIVATE_KEY (the treasury\'s private key) must be set for the treasury worker.');
  process.exit(1);
}

const db = createPool(cfg.db);
const ctx = { cfg, db, mailer: createMailer(cfg.smtp, console), log: console };
const treasury = createPayoutWallet({
  rpcUrl: cfg.chain.rpcUrl, privateKey: key, usdtAddress: cfg.chain.usdtAddress, chainId: cfg.chain.chainId,
});

const mnemonic = process.env.DEPOSIT_MNEMONIC;
let sweeper = null;
if (!mnemonic) {
  console.log('DEPOSIT_MNEMONIC is not set: sweeping is off.');
} else if (!seedMatchesXpub(mnemonic, cfg.depositXpub)) {
  console.error('DEPOSIT_MNEMONIC does not give the same deposit addresses as DEPOSIT_XPUB: sweeping is off.');
} else {
  sweeper = createSweepChain({ rpcUrl: cfg.chain.rpcUrl, mnemonic, usdtAddress: cfg.chain.usdtAddress, chainId: cfg.chain.chainId });
}

const opts = {
  confirmations: Number(process.env.PAYOUT_CONFIRMATIONS || 3),
  minNative: toUnits(process.env.PAYOUT_MIN_BNB || '0.005'),
};
const sweepOpts = {
  confirmations: Number(process.env.SWEEP_CONFIRMATIONS || process.env.PAYOUT_CONFIRMATIONS || 3),
  minUsdt: toUnits(process.env.SWEEP_MIN_USDT || '1'),
  gasBufferPercent: Number(process.env.SWEEP_GAS_BUFFER_PERCENT || 20),
  maxAttempts: Number(process.env.SWEEP_MAX_ATTEMPTS || 3),
  minTreasuryBnb: toUnits(process.env.PAYOUT_MIN_BNB || '0.005'),
};
const IDLE_MS = Number(process.env.PAYOUT_POLL_MS || 10_000);
const SWEEP_IDLE_MS = Number(process.env.SWEEP_POLL_MS || 60_000);
let stopping = false;
let nextSweepLook = 0;

console.log(`treasury worker started for ${treasury.address}${sweeper ? ', sweeping on' : ''}`);

/** The key must be the treasury's: otherwise withdrawals would be paid, and gas sent, from the wrong wallet. */
async function treasuryMatches() {
  const t = await currentTreasury(db);
  if (t && t.address.toLowerCase() === treasury.address.toLowerCase()) return t.address;
  const message = t
    ? `This worker holds the key of ${treasury.address}, but the treasury is ${t.address}. Put the treasury's key in .env.payout and restart the worker.`
    : 'No treasury is set yet. Set it in the back office (Wallet & Treasury).';
  await db.query(
    "INSERT INTO worker_state (name, value) VALUES ('payout.status', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
    [JSON.stringify({ address: treasury.address, message, at: new Date().toISOString() })],
  );
  return null;
}

async function loop() {
  while (!stopping) {
    let wait = IDLE_MS;
    try {
      const treasuryAddress = await treasuryMatches();
      if (treasuryAddress) {
        const r = await processNextPayout(ctx, treasury, opts);
        if (r.action !== 'idle') console.log(JSON.stringify(r));
        if (['sent', 'failed', 'dropped', 'broadcast', 'skipped'].includes(r.action)) wait = 1_000;
        if (['confirming', 'waiting'].includes(r.action)) wait = 3_000;
        // Sweep when no withdrawal needs the treasury. Sweeping also brings the USDT that withdrawals are paid from.
        if (sweeper && ['idle', 'insufficient', 'waiting_sweep'].includes(r.action)) {
          const busy = await db.query("SELECT 1 FROM sweeps WHERE status IN ('ready','funding','sweeping') LIMIT 1").then(([x]) => x.length > 0);
          if (busy || Date.now() >= nextSweepLook) {
            const s = await processNextSweep(ctx, treasury, sweeper, { ...sweepOpts, treasuryAddress });
            if (s.action !== 'idle') console.log(JSON.stringify({ sweep: s }));
            if (['idle', 'insufficient_gas', 'seed_mismatch', 'failed'].includes(s.action)) nextSweepLook = Date.now() + SWEEP_IDLE_MS;
            else if (s.action !== 'waiting_treasury') wait = Math.min(wait, ['confirming', 'confirming_gas', 'waiting', 'waiting_gas'].includes(s.action) ? 3_000 : 1_000);
          }
        }
      }
    } catch (err) {
      console.error('treasury worker step failed; will retry', err);
    }
    await new Promise((res) => setTimeout(res, wait));
  }
  await db.end();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
loop();

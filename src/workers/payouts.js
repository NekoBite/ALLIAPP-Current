// The treasury worker (PM2 name allirun-payouts, `npm run worker:payouts`): the only process that holds the HOT WALLET's
// private key. The hot wallet pays approved withdrawals, pays the BNB gas for everything, receives members' deposits as
// they are swept (sending each deposit address its gas first), and moves funds on to the TREASURY when staff ask. The
// treasury itself is watch-only: the client's own wallet, address only (see migrations/016_hot_wallet.sql).
// One process, so the hot wallet's nonces never clash.
//
// .env.payout (chmod 600, read by this worker only):
//   PAYOUT_PRIVATE_KEY   the hot wallet's private key (`npm run hot-wallet -- new` makes one).
//   DEPOSIT_MNEMONIC     the deposit seed phrase that DEPOSIT_XPUB was made from. Without it, sweeping is off.
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { createMailer } from '../lib/mailer.js';
import { createPayoutWallet } from '../lib/payout.js';
import { createSweepChain, seedMatchesXpub } from '../lib/sweep.js';
import { processNextPayout } from '../services/payouts.js';
import { processNextSweep, takeSweepRequest } from '../services/sweeps.js';
import { processNextTransfer, recordWallets } from '../services/hotwallet.js';
import { toUnits } from '../lib/money.js';
import { recordCrashes, recordError, recordResult } from '../services/errorLog.js';

const cfg = loadConfig();
const key = process.env.PAYOUT_PRIVATE_KEY || process.env.TREASURY_PRIVATE_KEY;
if (!cfg.chain.rpcUrl || !key) {
  console.error('BSC_RPC_URL and PAYOUT_PRIVATE_KEY (the hot wallet\'s private key) must be set for the treasury worker.');
  process.exit(1);
}

const db = createPool(cfg.db);
recordCrashes(db, 'payouts');
const failed = (context, err) => recordError(db, { source: 'payouts', context, err });
const ctx = { cfg, db, mailer: createMailer(cfg.smtp, console, { publicUrl: cfg.publicUrl }), log: console };
const hot = createPayoutWallet({
  rpcUrl: cfg.chain.rpcUrl, privateKey: key, usdtAddress: cfg.chain.usdtAddress, alliAddress: cfg.chain.alliAddress, chainId: cfg.chain.chainId,
});

const mnemonic = process.env.DEPOSIT_MNEMONIC;
let sweeper = null;
if (!mnemonic) {
  console.log('DEPOSIT_MNEMONIC is not set: sweeping is off.');
} else if (!seedMatchesXpub(mnemonic, cfg.depositXpub)) {
  console.error('DEPOSIT_MNEMONIC does not give the same deposit addresses as DEPOSIT_XPUB: sweeping is off.');
  await failed('sweeping', 'DEPOSIT_MNEMONIC does not give the same deposit addresses as DEPOSIT_XPUB: sweeping is off');
} else {
  sweeper = createSweepChain({
    rpcUrl: cfg.chain.rpcUrl, mnemonic, usdtAddress: cfg.chain.usdtAddress, alliAddress: cfg.chain.alliAddress, chainId: cfg.chain.chainId,
  });
}

const opts = {
  confirmations: Number(process.env.PAYOUT_CONFIRMATIONS || 3),
  minNative: toUnits(process.env.PAYOUT_MIN_BNB || '0.005'),
};
const sweepOpts = {
  confirmations: Number(process.env.SWEEP_CONFIRMATIONS || process.env.PAYOUT_CONFIRMATIONS || 3),
  minUsdt: toUnits(process.env.SWEEP_MIN_USDT || '1'),
  minAlli: toUnits(process.env.SWEEP_MIN_ALLI || '1'),
  gasBufferPercent: Number(process.env.SWEEP_GAS_BUFFER_PERCENT || 20),
  maxAttempts: Number(process.env.SWEEP_MAX_ATTEMPTS || 3),
  minTreasuryBnb: toUnits(process.env.PAYOUT_MIN_BNB || '0.005'),
};
const IDLE_MS = Number(process.env.PAYOUT_POLL_MS || 10_000);
const SWEEP_IDLE_MS = Number(process.env.SWEEP_POLL_MS || 60_000);
let stopping = false;
let nextSweepLook = 0;

const WALLETS_MS = Number(process.env.WALLETS_POLL_MS || 30_000);
let nextWalletsLook = 0;

console.log(`treasury worker started: hot wallet ${hot.address}${sweeper ? ', sweeping on' : ''}`);

async function loop() {
  while (!stopping) {
    let wait = IDLE_MS;
    try {
      // Balances of the hot wallet and the treasury for the back office, and the low-BNB alert.
      if (Date.now() >= nextWalletsLook) {
        await recordWallets(ctx, hot).catch(async (err) => {
          console.error('reading wallet balances failed', err.shortMessage || err.message);
          await failed('reading wallet balances', err);
        });
        nextWalletsLook = Date.now() + WALLETS_MS;
      }
      const r = await processNextPayout(ctx, hot, opts);
      if (r.action !== 'idle') console.log(JSON.stringify(r));
      await recordResult(db, 'withdrawal', r);
      if (['sent', 'failed', 'dropped', 'broadcast', 'skipped'].includes(r.action)) wait = 1_000;
      if (['confirming', 'waiting'].includes(r.action)) wait = 3_000;
      // Moves to the treasury, when no withdrawal is on its way.
      if (['idle', 'insufficient', 'waiting_sweep'].includes(r.action)) {
        const t = await processNextTransfer(ctx, hot, opts);
        if (t.action !== 'idle') {
          console.log(JSON.stringify({ transfer: t }));
          await recordResult(db, 'treasury move', t);
          wait = Math.min(wait, ['confirming', 'waiting', 'waiting_hot_wallet'].includes(t.action) ? 3_000 : 1_000);
          nextWalletsLook = Math.min(nextWalletsLook, Date.now() + 5_000);
        }
      }
      // The back office's "Sweep now" button: look at once instead of waiting for the next poll.
      if (sweeper && await takeSweepRequest(db)) { nextSweepLook = 0; console.log('sweep requested from the back office'); }
      // Sweep when no withdrawal needs the hot wallet. Sweeping also brings the USDT and ALLI that withdrawals are paid from.
      if (sweeper && ['idle', 'insufficient', 'waiting_sweep'].includes(r.action)) {
        const busy = await db.query("SELECT 1 FROM sweeps WHERE status IN ('ready','funding','sweeping') LIMIT 1").then(([x]) => x.length > 0);
        if (busy || Date.now() >= nextSweepLook) {
          const s = await processNextSweep(ctx, hot, sweeper, { ...sweepOpts, hotWalletAddress: hot.address });
          if (s.action !== 'idle') console.log(JSON.stringify({ sweep: s }));
          await recordResult(db, 'sweep', s);
          if (['idle', 'insufficient_gas', 'seed_mismatch', 'failed'].includes(s.action)) nextSweepLook = Date.now() + SWEEP_IDLE_MS;
          else if (s.action !== 'waiting_treasury') wait = Math.min(wait, ['confirming', 'confirming_gas', 'waiting', 'waiting_gas'].includes(s.action) ? 3_000 : 1_000);
        }
      }
    } catch (err) {
      console.error('treasury worker step failed; will retry', err);
      await failed('treasury worker step', err);
    }
    await new Promise((res) => setTimeout(res, wait));
  }
  await db.end();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; });
loop();

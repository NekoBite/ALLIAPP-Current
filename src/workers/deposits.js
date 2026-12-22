// Long-running deposit watcher. Run it as its own process (PM2), separate from the web server.
//
// Two ways in, both credit through the same idempotent path, so a deposit is never credited twice:
//  - live (BSC_WS_URL set): the RPC pushes USDT transfers into deposit addresses over a WebSocket, and each is
//    credited as soon as it has its confirmations: seconds;
//  - polling (always): eth_getLogs over every block since the last check. With the live feed connected this is only a
//    backstop for anything missed while the socket was down, so it runs less often (DEPOSIT_BACKSTOP_POLL_MS).
import { JsonRpcProvider } from 'ethers';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { scanDeposits, recordDepositStatus, depositTokenNames } from '../services/deposits.js';
import { startLiveDeposits } from '../services/liveDeposits.js';
import { reconcileDeposits, unexplainedEmail } from '../services/reconcile.js';
import { notifySuperadmins } from '../services/treasury.js';
import { createMailer } from '../lib/mailer.js';
import { recordCrashes, recordError, recordingLog } from '../services/errorLog.js';

const cfg = loadConfig();
if (!cfg.chain.rpcUrl) {
  console.error('BSC_RPC_URL is not set. Use a provider that allows eth_getLogs (e.g. NodeReal, Ankr, QuickNode).');
  process.exit(1);
}

const db = createPool(cfg.db);
recordCrashes(db, 'deposits');
const failed = (context, err) => recordError(db, { source: 'deposits', context, err });
const provider = new JsonRpcProvider(cfg.chain.rpcUrl, cfg.chain.chainId, { staticNetwork: true });
const INTERVAL_MS = Number(process.env.DEPOSIT_POLL_MS || 15_000);
const BACKSTOP_MS = Number(process.env.DEPOSIT_BACKSTOP_POLL_MS || 60_000);
// The deposit check (services/reconcile.js): every deposit address's balances against what was credited.
const RECONCILE_MS = Number(process.env.RECONCILE_POLL_MS || 10 * 60_000);
const mailer = createMailer(cfg.smtp, console, { publicUrl: cfg.publicUrl });
const log = {
  info: (o, m) => console.log(m ?? o, m ? JSON.stringify(o) : ''),
  warn: (o, m) => console.warn(m ?? o, m ? JSON.stringify(o) : ''),
  error: (o, m) => console.error(m ?? o, m ? JSON.stringify(o) : ''),
};
let stopping = false;

const live = cfg.chain.wsUrl
  ? startLiveDeposits({ db, url: cfg.chain.wsUrl, chain: cfg.chain, provider, log: recordingLog(db, 'deposits', 'live deposits', log) })
  : null;
if (!live) console.log('BSC_WS_URL is not set: deposits are found by polling only (every', INTERVAL_MS / 1000, 's).');

let okAt = null;
let nextReconcile = Date.now() + 30_000; // the first check soon after start, once a scan has run
const reconcileMemory = {};
async function reconcile() {
  const r = await reconcileDeposits({
    db, provider, chain: cfg.chain, log: recordingLog(db, 'deposits', 'deposit check', log), memory: reconcileMemory,
    alert: (items) => notifySuperadmins({ db, mailer, log: console }, unexplainedEmail(items)),
  });
  if (r.credited.length || r.unexplained.length) {
    console.log(`deposit check: ${r.checked} addresses, credited ${r.credited.length} missed deposit(s), ${r.unexplained.length} not explained`);
  }
}
// What this watcher looks for, reported with every check so the back office can tell when it is running older code.
const tokens = depositTokenNames(cfg.chain);
console.log(`deposit watcher started: watching ${tokens.join(' and ')} deposits`);
async function loop() {
  while (!stopping) {
    const seen = {};
    let error = null;
    try {
      const r = await scanDeposits({ db, provider, chain: cfg.chain, seen });
      if (r) console.log(`scanned ${r.from}-${r.to}, credited ${r.credited}`);
      okAt = new Date().toISOString();
      if (RECONCILE_MS > 0 && Date.now() >= nextReconcile) {
        nextReconcile = Date.now() + RECONCILE_MS;
        await reconcile().catch(async (err) => {
          console.error('deposit check failed; will retry', err.shortMessage || err.message);
          await failed('deposit check', err);
        });
      }
    } catch (err) {
      error = String(err?.shortMessage || err?.message || err).slice(0, 300);
      // A provider that refuses eth_getLogs outright gets one clear line, not a stack trace every poll.
      if (err?.code === 'RPC_REFUSES_GETLOGS') console.error(`deposit scan failed; will retry. ${err.message}`);
      else console.error('deposit scan failed; will retry', err);
      await failed('deposit scan', err);
    }
    const liveOn = live ? live.status().connected : null;
    await recordDepositStatus(db, { okAt, error, head: seen.head ?? null, confirmations: cfg.chain.confirmations, live: liveOn, tokens })
      .catch(async (err) => {
        console.error('could not save the deposit status', err.message);
        await failed('saving the deposit status', err);
      });
    await new Promise((res) => setTimeout(res, liveOn ? BACKSTOP_MS : INTERVAL_MS));
  }
  live?.stop();
  await db.end();
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; live?.stop(); });
loop();

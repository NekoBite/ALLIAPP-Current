import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createMailer } from './lib/mailer.js';
import { buildApp } from './app.js';
import { createChainReader } from './lib/chainReader.js';
import { startNotificationJobs } from './services/notify.js';
import { recordCrashes, recordingLog } from './services/errorLog.js';

const cfg = loadConfig();
if (cfg.isProd && !cfg.depositXpub) {
  console.error('DEPOSIT_XPUB must be set in production, or new users get no deposit address.');
  process.exit(1);
}

const db = createPool(cfg.db);
recordCrashes(db, 'web');
// Read-only chain access (members' own-wallet ALLI, crediting a missed deposit from the back office). Null without an RPC.
const chainReader = createChainReader({
  rpcUrl: cfg.chain.rpcUrl, chainId: cfg.chain.chainId, usdtAddress: cfg.chain.usdtAddress, alliAddress: cfg.chain.alliAddress,
  log: recordingLog(db, 'web', 'reading the chain', console),
});
const ctx = { cfg, db, mailer: null, chainReader };
const app = await buildApp(ctx);
ctx.mailer = createMailer(cfg.smtp, app.log, { publicUrl: cfg.publicUrl });
ctx.log = app.log;

await app.listen({ port: cfg.port, host: cfg.host });
// Emails waiting in the outbox (notifications, announcements) and membership reminders. Run one web process.
startNotificationJobs(ctx);

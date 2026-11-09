import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createMailer } from './lib/mailer.js';
import { buildApp } from './app.js';

const cfg = loadConfig();
if (cfg.isProd && !cfg.depositXpub) {
  console.error('DEPOSIT_XPUB must be set in production, or new users get no deposit address.');
  process.exit(1);
}

const db = createPool(cfg.db);
const ctx = { cfg, db, mailer: null };
const app = await buildApp(ctx);
ctx.mailer = createMailer(cfg.smtp, app.log);

await app.listen({ port: cfg.port, host: cfg.host });

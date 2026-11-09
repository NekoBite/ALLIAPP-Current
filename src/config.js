import 'dotenv/config';

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

function int(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

export function loadConfig(overrides = {}) {
  const env = process.env.NODE_ENV || 'development';
  const cfg = {
    env,
    isProd: env === 'production',
    port: int('PORT', 3000),
    host: process.env.HOST || '127.0.0.1',
    publicUrl: process.env.PUBLIC_URL || 'http://localhost:3000',
    // Back-office hostname, e.g. admin.allicoin.io. When set, the admin UI and /api/admin
    // answer only on this host. Left empty (local development), the back office is at /admin/.
    adminHost: (process.env.ADMIN_HOST || '').toLowerCase(),

    db: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: int('DB_PORT', 3306),
      user: process.env.DB_USER || 'allirun',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'allirun_dev',
    },

    // Used to hash login codes and encrypt 2FA secrets. 32+ random bytes, never committed.
    appSecret: process.env.APP_SECRET || (env === 'production' ? required('APP_SECRET') : 'dev-only-secret-change-me'),

    smtp: {
      url: process.env.SMTP_URL || '',
      from: process.env.MAIL_FROM || 'ALLI Run <no-reply@allicoin.io>',
    },

    chain: {
      rpcUrl: process.env.BSC_RPC_URL || '',
      // 56 = BNB Smart Chain mainnet, 97 = testnet (for a dry run with test USDT).
      chainId: int('CHAIN_ID', 56),
      // BEP-20 USDT ("BSC-USD") on BNB Smart Chain. Verify on BscScan before going live.
      usdtAddress: process.env.USDT_ADDRESS || '0x55d398326f99059fF775485246999027B3197955',
      confirmations: int('DEPOSIT_CONFIRMATIONS', 15),
      startBlock: int('DEPOSIT_START_BLOCK', 0),
      blockChunk: int('DEPOSIT_BLOCK_CHUNK', 1000),
    },

    // Account-level extended PUBLIC key (m/44'/60'/0'). Deposit addresses are derived from it;
    // it cannot spend funds. The matching seed must never be on the web server.
    depositXpub: process.env.DEPOSIT_XPUB || '',

    // A new treasury address only takes effect after this many hours. Deliberately an env var,
    // not an admin-panel setting, so a compromised admin account cannot shorten it.
    treasuryChangeDelayHours: Math.max(1, int('TREASURY_CHANGE_DELAY_HOURS', 24)),
    // Back-office two-factor authentication. ON by default. ADMIN_2FA=off is for testing only:
    // staff then sign in with the emailed code alone, and approvals/adjustments need no 2FA code.
    // Switch it back on before real money moves.
    adminRequire2fa: (process.env.ADMIN_2FA || 'on').toLowerCase() !== 'off',
    // Treasury changes also require the session to be this fresh.
    recentAuthMinutes: int('RECENT_AUTH_MINUTES', 30),

    sessionDays: int('SESSION_DAYS', 30),
    loginCodeMinutes: int('LOGIN_CODE_MINUTES', 10),
    loginCodesPerHour: int('LOGIN_CODES_PER_HOUR', 5),
    // Per-IP limits: sign-in endpoints per 10 minutes, and all requests per minute.
    authRateLimit: int('AUTH_RATE_LIMIT', 10),
    rateLimitPerMinute: int('RATE_LIMIT_PER_MINUTE', 120),
  };
  return { ...cfg, ...overrides };
}

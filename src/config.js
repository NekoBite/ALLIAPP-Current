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

    // Who sees Error Logs in the back office: these staff emails only, not even other superadmins. Empty: `audit.view`.
    techOperators: (process.env.TECH_OPERATOR_EMAILS || '').toLowerCase().split(',').map((e) => e.trim()).filter(Boolean),

    db: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: int('DB_PORT', 3306),
      user: process.env.DB_USER || 'allirun',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'allirun_dev',
    },

    // Used to hash login codes. 32+ random bytes, never committed.
    appSecret: process.env.APP_SECRET || (env === 'production' ? required('APP_SECRET') : 'dev-only-secret-change-me'),

    smtp: {
      url: process.env.SMTP_URL || '',
      from: process.env.MAIL_FROM || 'ALLI APP <no-reply@allicoin.io>',
    },

    chain: {
      rpcUrl: process.env.BSC_RPC_URL || '',
      // Optional WebSocket (wss://) endpoint of the same kind of provider: deposits are pushed live instead of waiting for
      // the next poll. See src/workers/deposits.js.
      wsUrl: process.env.BSC_WS_URL || '',
      // 56 = BNB Smart Chain mainnet, 97 = testnet (for a dry run with test USDT).
      chainId: int('CHAIN_ID', 56),
      // Where transaction links point, in emails and the back office.
      explorerUrl: int('CHAIN_ID', 56) === 97 ? 'https://testnet.bscscan.com' : 'https://bscscan.com',
      // BEP-20 USDT ("BSC-USD") on BNB Smart Chain. Verify on BscScan before going live.
      usdtAddress: process.env.USDT_ADDRESS || '0x55d398326f99059fF775485246999027B3197955',
      // ALLICOIN (BEP-20). Shown for the hot wallet and the treasury, and can be moved to the treasury. None on testnet
      // unless ALLI_ADDRESS is set.
      alliAddress: process.env.ALLI_ADDRESS ?? (int('CHAIN_ID', 56) === 56 ? '0x823FD06ADaA5588140552C50e453885d35a5A1Fd' : ''),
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
    // Treasury changes also require the session to be this fresh.
    recentAuthMinutes: int('RECENT_AUTH_MINUTES', 30),

    sessionDays: int('SESSION_DAYS', 30),
    loginCodeMinutes: int('LOGIN_CODE_MINUTES', 10),
    loginCodesPerHour: int('LOGIN_CODES_PER_HOUR', 5),
    // Minimum wait before another code can be sent to the same email (the "Resend in 0:42" countdown).
    resendSeconds: int('RESEND_SECONDS', 60),

    // "Continue with Google". Both must be set for the button to work; otherwise it shows greyed out.
    // The redirect URI must be registered in Google Cloud exactly as written here.
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    },
    // Per-IP limits: sign-in endpoints per 10 minutes, and all requests per minute.
    authRateLimit: int('AUTH_RATE_LIMIT', 10),
    // Password sign-in has no attempt limit per member in this phase; this per-IP ceiling only stops a flood
    // (every check costs about a second of CPU), and is high enough for a shared mobile or office address.
    passwordRateLimit: int('PASSWORD_RATE_LIMIT', 120),
    rateLimitPerMinute: int('RATE_LIMIT_PER_MINUTE', 120),
  };
  return { ...cfg, ...overrides };
}

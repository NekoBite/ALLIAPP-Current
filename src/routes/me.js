import { isAddress } from 'ethers';
import { setUsername, isActiveMember, getUser } from '../services/users.js';
import { ValidationError } from '../services/settings.js';
import { balanceOf } from '../services/ledger.js';
import { buyMembership, buyExtraRuns, extraRunsThisMonth } from '../services/purchase.js';
import { downline } from '../services/referral.js';
import { setPassword } from '../services/auth.js';
import { SESSION_COOKIE } from '../constants.js';
import { currentSettings } from '../services/settings.js';
import { STAFF_ROLES } from '../services/staff.js';
import { requestWithdrawal, cancelWithdrawal, listUserWithdrawals } from '../services/withdrawals.js';
import { memberRunCycleHistory } from '../services/runcycles.js';
import { memberStarHistory } from '../services/stars.js';
import { startRun } from '../services/runs.js';

export default async function meRoutes(app) {
  const { ctx } = app;
  app.addHook('preHandler', app.requireUser);

  app.get('/', async (req) => {
    const u = req.user;
    const { config } = await currentSettings(ctx.db);
    let sponsor = null;
    if (u.sponsor_id) sponsor = (await getUser(ctx.db, u.sponsor_id))?.username ?? null;
    return {
      email: u.email,
      username: u.username,
      joinedAt: u.created_at,
      role: u.role,
      hasPassword: !!u.password_hash,
      needsPassword: !u.password_hash,
      walletAddress: u.wallet_address,
      // The "wallet is ready" screen is for members, once, after the first sign-in. Staff never see it.
      onboarded: !!u.onboarded_at || STAFF_ROLES.includes(u.role),
      sponsor,
      balance: await balanceOf(ctx.db, u.id),
      depositAddress: u.deposit_address,
      membership: { active: isActiveMember(u), expiresAt: u.membership_expires_at },
      runCycles: u.run_cycles,
      stars: u.stars,
      // The test run button, and whether commission needs an active membership (so the page can say so only when it is true).
      webTestRun: config.webTestRun,
      runCyclesPerMembership: config.runCyclesPerMembership,
      commissionNeedsMembership: config.requireActiveMembership,
      starValue: config.starValue,
      referralLink: u.username ? `${ctx.cfg.publicUrl}/r/${u.username}` : null,
      membershipPrice: config.membershipPrice,
      membershipDays: config.membershipDays,
      extraRuns: {
        price: config.extraRunPrice,
        onSale: Number(config.extraRunPrice) > 0,
        maxPerMonth: config.extraRunMaxPerMonth,
        boughtThisMonth: await extraRunsThisMonth(ctx.db, u.id),
      },
      withdrawals: {
        enabled: config.withdrawalsEnabled,
        min: config.minWithdrawal,
        fee: config.withdrawalFee,
        dailyLimit: config.dailyWithdrawalLimit,
      },
    };
  });

  app.put('/username', async (req) => {
    return { username: await setUsername(ctx.db, req.user.id, req.body?.username) };
  });

  app.post('/membership', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const key = req.headers['idempotency-key'];
    return buyMembership(ctx.db, {
      userId: req.user.id,
      idempotencyKey: typeof key === 'string' && key.length <= 64 ? key : null,
    });
  });

  app.post('/extra-runs', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const key = req.headers['idempotency-key'];
    return buyExtraRuns(ctx.db, {
      userId: req.user.id,
      quantity: req.body?.quantity,
      idempotencyKey: typeof key === 'string' && key.length <= 64 ? key : null,
    });
  });

  app.get('/withdrawals', async (req) => listUserWithdrawals(ctx.db, req.user.id));

  app.post('/withdrawals', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const key = req.headers['idempotency-key'];
    return requestWithdrawal(ctx, {
      userId: req.user.id,
      toAddress: req.body?.toAddress,
      amount: req.body?.amount,
      idempotencyKey: typeof key === 'string' && key.length <= 64 ? key : null,
    });
  });

  app.post('/withdrawals/:id/cancel', async (req) => cancelWithdrawal(ctx, { userId: req.user.id, id: Number(req.params.id) }));

  // The member's own wallet. The keys are made in their browser and shown to them once; only the public
  // address comes here. Saving it also ends onboarding, so the "wallet is ready" screen is shown once.
  app.post('/wallet-ready', async (req) => {
    const address = req.body?.address;
    if (typeof address !== 'string' || !isAddress(address)) throw new ValidationError('That is not a valid wallet address');
    await ctx.db.query(
      'UPDATE users SET wallet_address = COALESCE(wallet_address, ?), onboarded_at = COALESCE(onboarded_at, UTC_TIMESTAMP()) WHERE id = ?',
      [address, req.user.id],
    );
    return { ok: true };
  });

  app.put('/password', { config: { rateLimit: { max: ctx.cfg.authRateLimit, timeWindow: '10 minutes' } } }, async (req) => {
    await setPassword(ctx, req.user, req.cookies[SESSION_COOKIE], req.body?.password);
    return { ok: true };
  });

  app.get('/downline', async (req) => {
    const { config } = await currentSettings(ctx.db);
    const depth = Math.max(1, config.commissionLevels.length);
    const members = await downline(ctx.db, req.user.id, depth);
    // Who sits under whom, for the genealogy tree, without handing out internal ids: each member gets a key that only
    // means something inside this answer, and `parent` is the key of the member they joined under (null: under you).
    const keyOf = new Map(members.map((m, i) => [m.id, `m${i + 1}`]));
    return {
      generations: depth,
      members: members.map(({ id, sponsorId, ...m }) => ({
        key: keyOf.get(id),
        parent: sponsorId === req.user.id ? null : keyOf.get(sponsorId) ?? null,
        ...m,
      })),
    };
  });

  // Starts a run: uses one run cycle, with or without a membership. Body: { source: 'app' | 'web' } (default 'app'). An optional
  // Idempotency-Key header makes a retried request safe. 402 when there are no run cycles left.
  app.post('/runs', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const key = req.headers['idempotency-key'];
    return startRun(ctx, req.user.id, { source: req.body?.source ?? 'app', idempotencyKey: typeof key === 'string' ? key : null });
  });

  // Run cycles that were not bought (free cycles, runs, changes by staff). The internal reason is never included.
  app.get('/run-cycles', async (req) => {
    const rows = await memberRunCycleHistory(ctx.db, req.user.id, 100);
    return rows.map((r) => ({ id: r.id, kind: r.kind, amount: r.amount, balanceAfter: r.balance_after, note: r.note, createdAt: r.created_at, test: r.kind === 'run' && !r.run_member }));
  });

  // Stars history. The internal reason is never included.
  app.get('/stars', async (req) => {
    const rows = await memberStarHistory(ctx.db, req.user.id, 100);
    return rows.map((r) => ({ id: r.id, kind: r.kind, amount: r.amount, balanceAfter: r.balance_after, note: r.note, createdAt: r.created_at }));
  });

  app.get('/transactions', async (req) => {
    const [rows] = await ctx.db.query(
      `SELECT l.id, l.amount, l.kind, l.created_at,
              c.generation, buyer.username AS from_username, d.tx_hash
         FROM ledger_entries l
         LEFT JOIN commissions c ON l.kind = 'commission' AND c.purchase_id = l.ref_id AND c.beneficiary_id = l.user_id
         LEFT JOIN purchases p ON p.id = c.purchase_id
         LEFT JOIN users buyer ON buyer.id = p.user_id
         LEFT JOIN deposits d ON l.ref_type = 'deposit' AND d.id = l.ref_id
        WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 100`,
      [req.user.id],
    );
    return rows;
  });
}

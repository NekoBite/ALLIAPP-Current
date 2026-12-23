import { listNotifications, markRead, setEmailNotifications, unreadCount } from '../services/notify.js';
import { isAddress } from 'ethers';
import { setUsername, isActiveMember, getUser } from '../services/users.js';
import { ValidationError } from '../services/settings.js';
import { balanceOf } from '../services/ledger.js';
import { fromUnits } from '../lib/money.js';
import { buyMembership, buyExtraRuns, extraRunsThisMonth } from '../services/purchase.js';
import { downline } from '../services/referral.js';
import { setPassword } from '../services/auth.js';
import { sessionToken } from '../lib/session.js';
import { currentSettings } from '../services/settings.js';
import { STAFF_ROLES } from '../services/staff.js';
import { requestWithdrawal, cancelWithdrawal, listUserWithdrawals, freeTierWithdrawable } from '../services/withdrawals.js';
import { sendTransfer, listTransfers, lookupTransferRecipient } from '../services/transfers.js';
import { memberRunCycleHistory } from '../services/runcycles.js';
import { memberStarHistory } from '../services/stars.js';
import { startRun, checkpointRun, finishRun, activeRun, starsEarnedToday } from '../services/runs.js';
import { swapStars, swapInfo, alliHistory, alliSources } from '../services/swap.js';
import { onChainAlli } from '../services/alliReport.js';
import { gardenView, picksHistory, stakeAlli, buyUsdtSeeds, unstake, pickUp, morningDew, dividendReport } from '../services/garden.js';
import { SHOE_TIER_NAMES, SHOE_TIERS } from '../services/settings.js';
import { shoeTierOf, shoeTierFrom } from '../services/shoes.js';
import {
  memberLegacyStatus, claimByEmail, createLegacyRequest, memberLegacyMessage, dismissLegacyPrompt, markLegacyRead, oldTeam,
} from '../services/legacy.js';
import { createIssue } from '../services/issues.js';

// Rate limits counted per signed-in member rather than per IP address: runners on one mobile network often share an IP,
// and a run saves its steps every 30 seconds.
const perMember = (max) => ({
  rateLimit: { max, timeWindow: '1 minute', keyGenerator: (req) => { const s = sessionToken(req); return s ? `s:${s}` : req.ip; } },
});

export default async function meRoutes(app) {
  const { ctx } = app;
  app.addHook('preHandler', app.requireUser);

  // Report a problem, with an optional screenshot (base64, so the body limit is above the 2 MB picture's).
  app.post('/issues', { bodyLimit: 3 * 1024 * 1024, config: perMember(5) }, async (req) =>
    createIssue(ctx.db, req.user.id, req.body));

  app.get('/', async (req) => {
    const u = req.user;
    const { config } = await currentSettings(ctx.db);
    let sponsor = null;
    if (u.sponsor_id) sponsor = (await getUser(ctx.db, u.sponsor_id))?.username ?? null;
    const shoe = await shoeTierOf(ctx.db, u, config);
    return {
      email: u.email,
      username: u.username,
      joinedAt: u.created_at,
      role: u.role,
      hasPassword: !!u.password_hash,
      needsPassword: !u.password_hash,
      walletAddress: u.wallet_address,
      // Always true: no wallet is made at sign-up any more, so there is no "wallet is ready" screen to send anyone to.
      // Members used to get a wallet made in their browser, with its recovery phrase shown once; tokens sent to it
      // were never credited, and without the phrase no one could move them. Kept for app builds still in browsers.
      onboarded: true,
      // The "Were you an AURA RUN member?" step, shown once (GET /api/me/legacy has the details).
      legacyPrompt: !u.legacy_prompted_at && !u.legacy && !STAFF_ROLES.includes(u.role),
      // Whether the app shows that step right after signing in. False: it is not pushed at sign-up; the member was sent
      // a notice that opens it, and Account › Old AURA RUN account still has it.
      legacyAtSignup: config.legacyStepAtSignup !== false,
      legacy: !!u.legacy,
      // The bell: how many notices are unread, and whether team/commission/announcement emails are on.
      unreadNotifications: await unreadCount(ctx.db, u.id),
      emailNotifications: u.email_notifications !== 0,
      sponsor,
      balance: await balanceOf(ctx.db, u.id),
      depositAddress: u.deposit_address,
      membership: { active: isActiveMember(u), expiresAt: u.membership_expires_at },
      runCycles: u.run_cycles,
      stars: u.stars,
      alliBalance: u.alli_balance,
      // Where the ALLI held in ALLI APP came from, all time: swapped from stars (and old-account credit), and deposited
      // as the ALLI token to the member's deposit address. The balance is the two less what was withdrawn.
      alliSources: await alliSources(ctx.db, u.id),
      // Step rewards for the member's shoe tier, and the run the app should pick up again, if one is open.
      rewards: (() => {
        const tier = config.shoeTiers[shoe.tier];
        return {
          tier: shoe.tier, tierName: SHOE_TIER_NAMES[shoe.tier], active: tier.active,
          stepsPerReward: tier.stepsPerReward, starsPerReward: tier.starsPerReward, dailyStarLimit: tier.dailyStarLimit,
          runsPerRenewal: tier.runsPerRenewal, stepCarry: Math.min(u.step_carry, tier.stepsPerReward - 1),
        };
      })(),
      starsToday: await starsEarnedToday(ctx.db, u.id),
      activeRun: await activeRun(ctx.db, u.id),
      swap: swapInfo(config),
      // The test run button, and whether commission needs an active membership (so the page can say so only when it is true).
      webTestRun: config.webTestRun,
      // Every tier's step rewards, and how to reach the next one (src/services/shoes.js): a membership gives Silver, a
      // membership and `goldDirectReferrals` direct referrals on Silver or better give Gold.
      shoeTiers: SHOE_TIERS.map((key) => ({
        tier: key, name: SHOE_TIER_NAMES[key], active: config.shoeTiers[key].active,
        stepsPerReward: config.shoeTiers[key].stepsPerReward, starsPerReward: config.shoeTiers[key].starsPerReward,
      })),
      tierProgress: { membershipActive: shoe.membershipActive, silverDirects: shoe.silverDirects, goldDirectReferrals: shoe.goldDirectReferrals },
      // Run cycles a membership purchase or renewal adds: those of the tier the membership gives (Silver at least).
      runCyclesPerMembership: config.shoeTiers[shoeTierFrom({ stored: u.shoe_tier, membershipActive: true, silverDirects: shoe.silverDirects, goldDirectReferrals: shoe.goldDirectReferrals })].runsPerRenewal,
      commissionNeedsMembership: config.requireActiveMembership,
      starValue: config.starValue,
      referralLink: u.username ? `${ctx.cfg.publicUrl}/r/${u.username}` : null,
      // False hides the Garden referral program on every page of the app (back office: Garden).
      gardenReferralVisible: config.gardenReferralVisible !== false,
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
      // Member-to-member transfers: instant, no fee, final. The app shows the limits before the member types.
      transfers: {
        enabled: config.transfersEnabled,
        usdt: { min: config.minTransferUsdt, dailyLimit: config.dailyTransferUsdt },
        alli: { min: config.minTransferAlli, dailyLimit: config.dailyTransferAlli },
      },
      // ALLI held in ALLI APP, withdrawn as the ALLI token. `allowed`: false while the free-tier rule keeps all of this
      // member's ALLI in ALLI APP (they have no active membership and deposited no ALLI). `ownLimit`: under that
      // rule, the most they may withdraw now (the ALLI they deposited, less what they withdrew); null when no limit.
      alliWithdrawals: await (async () => {
        const left = await freeTierWithdrawable(ctx.db, u.id, config, 'ALLI');
        return {
          enabled: config.alliWithdrawalsEnabled && !!ctx.cfg.chain.alliAddress,
          min: config.minAlliWithdrawal,
          fee: config.alliWithdrawalFee,
          dailyLimit: config.dailyAlliWithdrawalLimit,
          allowed: left === null || left > 0n,
          ownLimit: left === null ? null : fromUnits(left),
        };
      })(),
      // ALLI is deposited to the same deposit address as USDT (null on a network with no ALLI contract).
      alliToken: ctx.cfg.chain.alliAddress || null,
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

  app.get('/withdrawals', async (req) => listUserWithdrawals(ctx.db, req.user.id, req.query?.currency === 'ALLI' ? 'ALLI' : 'USDT'));

  app.post('/withdrawals', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req) => {
    const key = req.headers['idempotency-key'];
    return requestWithdrawal(ctx, {
      userId: req.user.id,
      toAddress: req.body?.toAddress,
      currency: req.body?.currency === 'ALLI' ? 'ALLI' : 'USDT',
      amount: req.body?.amount,
      idempotencyKey: typeof key === 'string' && key.length <= 64 ? key : null,
    });
  });

  app.post('/withdrawals/:id/cancel', async (req) => cancelWithdrawal(ctx, { userId: req.user.id, id: Number(req.params.id) }));

  // Member-to-member transfers (src/services/transfers.js). Instant and final, so the client sends an idempotency key
  // and a retried request returns the first answer instead of sending twice.
  app.get('/transfers', async (req) => listTransfers(ctx.db, req.user.id, req.query?.currency === 'ALLI' ? 'ALLI' : 'USDT'));

  // The withdraw screen's check: is the address another member's deposit address? Then the money can go instantly.
  app.get('/transfers/lookup', { config: perMember(20) }, async (req) =>
    lookupTransferRecipient(ctx.db, { userId: req.user.id, address: req.query?.address }));


  app.post('/transfers', { config: perMember(5) }, async (req) => {
    const key = req.headers['idempotency-key'];
    return sendTransfer(ctx, {
      userId: req.user.id,
      to: req.body?.to,
      currency: req.body?.currency ?? 'USDT',
      amount: req.body?.amount,
      note: req.body?.note,
      idempotencyKey: typeof key === 'string' && key.length <= 64 ? key : null,
    });
  });

  // The member's own wallet, from the retired "wallet is ready" screen (an app build still open in a browser may send
  // it). The keys were made in their browser and shown to them once; only the public address comes here.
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
    await setPassword(ctx, req.user, req.sessionToken, req.body?.password);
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
      // Their old AURA RUN team not here yet (stand-ins, with a status), once their old account was moved (empty when
      // staff switched the old team off in Settings). Old clients ignore it; commission and team size count `members` only.
      oldTeam: config.oldTeamVisible === false ? [] : await oldTeam(ctx.db, req.user.id, new Map(members.map((m) => [Number(m.id), keyOf.get(m.id)])), depth),
    };
  });

  // Starts a run. Needs a run cycle but uses none: cycles are used when the run is paid, one per reward. Body:
  // { source: 'app' | 'web' } (default 'app'). An optional Idempotency-Key header makes a retried request safe.
  // 402 when there are no run cycles left.
  app.post('/runs', { config: perMember(20) }, async (req) => {
    const key = req.headers['idempotency-key'];
    return startRun(ctx, req.user.id, { source: req.body?.source ?? 'app', idempotencyKey: typeof key === 'string' ? key : null });
  });

  // Saves the steps counted so far ({ steps }), about every 30 seconds. Pays nothing; says when the app should stop.
  app.post('/runs/:id/checkpoint', { config: perMember(30) }, async (req) =>
    checkpointRun(ctx, req.user.id, Number(req.params.id), { steps: req.body?.steps }));

  // Stops the run and pays it ({ steps }): stars for every whole reward, leftover steps saved for the next run.
  app.post('/runs/:id/finish', { config: perMember(30) }, async (req) =>
    finishRun(ctx, req.user.id, Number(req.params.id), { steps: req.body?.steps }));

  // The Garden (src/services/garden.js): five staking pools. Shares are paid into the wallet at every sale; picking up
  // the fruit only shows them. Staking and taking out need an Idempotency-Key. Taking out stays open even when the
  // Garden is switched off: only staking closes.
  app.get('/garden', { config: perMember(60) }, async (req) => gardenView(ctx.db, req.user.id));
  app.get('/garden/picks', { config: perMember(30) }, async (req) => picksHistory(ctx.db, req.user.id, { cursor: req.query?.cursor, limit: req.query?.limit }));
  app.post('/garden/stake', { config: perMember(10) }, async (req) => stakeAlli(ctx, req.user.id, {
    pool: req.body?.pool, seeds: req.body?.seeds, terms: req.body?.terms, idempotencyKey: req.headers['idempotency-key'], ip: req.ip,
  }));
  app.post('/garden/usdt', { config: perMember(10) }, async (req) => buyUsdtSeeds(ctx, req.user.id, {
    pool: req.body?.pool || 'usdt', seeds: req.body?.seeds, terms: req.body?.terms, idempotencyKey: req.headers['idempotency-key'], ip: req.ip,
  }));
  app.post('/garden/stakes/:id/unstake', { config: perMember(10) }, async (req) => unstake(ctx, req.user.id, Number(req.params.id), {
    seeds: req.body?.seeds, idempotencyKey: req.headers['idempotency-key'], ip: req.ip,
  }));
  // A member's dividends from one pool (default the owner's): totals, a day-by-day series and the latest payments.
  app.get('/garden/dividends', { config: perMember(30) }, async (req) => dividendReport(ctx.db, req.user.id, { pool: req.query?.pool || 'owner', days: req.query?.days }));
  app.post('/garden/pick-up', { config: perMember(30) }, async (req) => pickUp(ctx, req.user.id, { stakeId: req.body?.stakeId ? Number(req.body.stakeId) : null }));
  app.post('/garden/activities/morning-dew', { config: perMember(30) }, async (req) => morningDew(ctx, req.user.id));

  // Swaps stars for ALLI ({ stars }). Idempotency-Key header required.
  app.post('/stars/swap', { config: perMember(10) }, async (req) => swapStars(ctx, req.user.id, {
    stars: req.body?.stars, idempotencyKey: req.headers['idempotency-key'], ip: req.ip,
  }));

  app.get('/alli', async (req) => alliHistory(ctx.db, req.user.id, 100));

  // The ALLI in the member's own wallet (the one made at sign-up), read on chain. It is theirs already and is not part
  // of their ALLI APP balance; the app shows it next to that balance and says to send ALLI to the deposit address.
  app.get('/alli-wallet', { config: perMember(30) }, async (req) => {
    const walletAddress = req.user.wallet_address ?? null;
    const r = await onChainAlli(ctx.chainReader, { walletAddress, depositAddress: null });
    return { available: r.wallet !== null, walletAddress, wallet: r.wallet };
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

  // ---- Old AURA RUN account ----
  // Status: whether to show the onboarding step, an old account with the member's own email (`match`), the one already
  // moved (`claimed`), and their latest request with its conversation.
  // ---- Notifications (the bell) ----
  app.get('/notifications', async (req) => listNotifications(ctx.db, req.user.id, { before: req.query?.before, limit: req.query?.limit }));
  app.post('/notifications/read', async (req) => markRead(ctx.db, req.user.id, req.body?.ids));
  app.put('/notifications/email', async (req) => setEmailNotifications(ctx.db, req.user.id, req.body?.on === true));

  app.get('/legacy', async (req) => memberLegacyStatus(ctx.db, req.user));
  // "That's my old account": the old account with the member's own email. Moves at once or goes to staff.
  app.post('/legacy/claim', { config: perMember(10) }, async (req) => claimByEmail(ctx, req.user, { ip: req.ip }));
  // A request for staff to find the old account: { oldEmail?, oldWallet?, oldSponsor?, contact, details? }.
  app.post('/legacy/requests', { config: perMember(10) }, async (req) => createLegacyRequest(ctx, req.user, req.body, { ip: req.ip }));
  app.post('/legacy/requests/:id/messages', { config: perMember(20) }, async (req) =>
    memberLegacyMessage(ctx, req.user, Number(req.params.id), req.body?.body));
  // "No, I'm new" (or "later"): the onboarding step is not shown again. The account screen still offers it.
  app.post('/legacy/dismiss', async (req) => { await dismissLegacyPrompt(ctx.db, req.user.id); return { ok: true }; });
  app.post('/legacy/read', async (req) => { await markLegacyRead(ctx.db, req.user.id); return { ok: true }; });

  app.get('/transactions', async (req) => {
    const [rows] = await ctx.db.query(
      `SELECT l.id, l.amount, l.kind, l.created_at,
              c.generation, buyer.username AS from_username, d.tx_hash
         FROM ledger_entries l
         LEFT JOIN commissions c ON l.kind = 'commission'
              AND (c.ledger_entry_id = l.id OR (c.ledger_entry_id IS NULL AND c.purchase_id = l.ref_id AND c.beneficiary_id = l.user_id))
         LEFT JOIN purchases p ON p.id = c.purchase_id
         LEFT JOIN users buyer ON buyer.id = p.user_id
         LEFT JOIN deposits d ON l.ref_type = 'deposit' AND d.id = l.ref_id
        WHERE l.user_id = ? ORDER BY l.id DESC LIMIT 100`,
      [req.user.id],
    );
    return rows;
  });
}

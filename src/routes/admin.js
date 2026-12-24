import { currentSettings, saveSettings, ValidationError, SHOE_TIERS } from '../services/settings.js';
import {
  currentTreasury, pendingTreasuryChanges, createTreasuryChallenge, requestTreasuryChange, cancelTreasuryChange,
  setInitialTreasuryFromAdmin,
} from '../services/treasury.js';
import { requestTransfer, cancelTransfer, listTransfers, walletsStatus } from '../services/hotwallet.js';
import { previewBroadcast, sendBroadcast, listBroadcasts } from '../services/notify.js';
import { sweepOverview, requestSweep } from '../services/sweeps.js';
import { audit } from '../services/audit.js';
import { ERROR_SOURCES } from '../services/errorLog.js';
import { listIssues, getIssue, issueScreenshot, setIssueStatus, replyIssue } from '../services/issues.js';
import { approveWithdrawals, rejectWithdrawal } from '../services/withdrawals.js';
import { payoutStatus } from '../services/payouts.js';
import { depositStatus, creditDepositTx } from '../services/deposits.js';
import { alliReport, memberAlli, onChainAlli, recentAlliDeposits } from '../services/alliReport.js';
import { upline } from '../services/referral.js';
import { post } from '../services/ledger.js';
import { adjustRunCycles, bulkGiveRunCycles, MAX_BULK_MEMBERS, staffRunCycleHistory } from '../services/runcycles.js';
import { adjustStars, staffStarHistory } from '../services/stars.js';
import { withTx } from '../db.js';
import {
  importArchive, legacyOverview, unansweredLegacyCount, notifyUnansweredLegacy, searchArchive, archiveMember, listRequests, getRequest, staffLegacyMessage,
  rejectRequest, previewApply, applyLegacy, repairOldSponsors, approveRequest, approveCertain, ASK_DETAILS,
} from '../services/legacy.js';
import { sponsorOverview, placeUnsponsored, teamByGeneration, changeSponsorById } from '../services/sponsor.js';
import { findUserByUsername } from '../services/users.js';
import { shoeTierOf } from '../services/shoes.js';
import { runReport, gardenReport, financeReport, membersByTier, TIER_RANK_SQL, tierRankArgs } from '../services/reports.js';
import { plantForMember, approvePlant, rejectPlant, correctTrees, adminTrees, adminPools, dryRun, listWhitelist, addToWhitelist, removeFromWhitelist, searchMembers } from '../services/garden.js';
import { previewBuyback, noticeBuyback, refundBuyback, cancelBuyback, listBuybacks } from '../services/gardenBuyback.js';
import { toUnits, fromUnits } from '../lib/money.js';
import { orderBy } from '../lib/sort.js';
import { publicSeason, seasonCalendar, seasonHiddenBy, SEASON_IDS, SEASON_NAMES, SEASON_TEXT, SEASON_TEXT_MAX } from '../services/season.js';
import {
  PERMISSIONS, STAFF_ROLES, permissionsOf, can, canSeeErrors, listStaff, addStaff, updateStaff, setSuspended,
} from '../services/staff.js';

const PAGE_SIZE = 50;
const COMMISSION_KEYS = [
  'membershipPrice', 'membershipDays', 'runCyclesPerMembership', 'requireActiveMembership', 'rollupCommission', 'commissionLevels',
  'extraRunPrice', 'extraRunMaxPerMonth', 'extraRunCommission', 'signupRunCycles',
  // Garden money settings: the payout share and split, the tree prices and the Garden referral commission.
  'gardenPools', 'gardenBuybackPct', 'gardenTeamPct', 'gardenCommission', 'gardenCollectAllFeeAlli',
];

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive). Defaults to the last 30 days. */
function dateRange(q, defaultDays = 30) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const today = new Date();
  const to = iso.test(q.to ?? '') ? new Date(`${q.to}T00:00:00Z`) : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const from = iso.test(q.from ?? '') ? new Date(`${q.from}T00:00:00Z`) : new Date(to.getTime() - (defaultDays - 1) * 86_400_000);
  const toExclusive = new Date(to.getTime() + 86_400_000);
  return { from, toExclusive, label: { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) } };
}

const page = (q) => Math.max(1, Number.parseInt(q.page, 10) || 1);
const like = (s) => `%${String(s).replace(/[%_\\]/g, '\\$&')}%`;
const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v instanceof Date ? v.toISOString() : String(v);
  // Prefix formula-looking cells so spreadsheets don't execute them.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export default async function adminRoutes(app) {
  const { ctx } = app;
  const { db, cfg } = ctx;
  const need = (permission) => ({ preHandler: app.requireStaff(permission) });

  /** Signed-in staff, any permission (session info for the back-office UI). */
  const staffOnly = {
    preHandler: async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'Sign in required' });
      if (!STAFF_ROLES.includes(req.user.role)) return reply.code(403).send({ error: 'This account does not have back-office access' });
    },
  };

  /** Error Logs: the tech operators when the server names them, else `audit.view`. */
  const errorViewer = {
    preHandler: [staffOnly.preHandler, async (req, reply) => {
      if (!canSeeErrors(req.user, cfg)) return reply.code(403).send({ error: 'You do not have permission for this' });
    }],
  };

  // ======================= Session =======================
  app.get('/me', staffOnly, async (req) => ({
    email: req.user.email,
    name: req.user.display_name,
    role: req.user.role,
    permissions: permissionsOf(req.user),
    permissionLabels: PERMISSIONS,
    errorLogs: canSeeErrors(req.user, cfg),
    // So the back office links to the right BscScan, and says so plainly when it runs on testnet.
    chainId: ctx.cfg.chain.chainId,
    explorerUrl: ctx.cfg.chain.explorerUrl,
  }));

  // ======================= Dashboard =======================
  app.get('/dashboard', need('finance.view'), async (req) => {
    const r = dateRange(req.query);
    const args = [r.from, r.toExclusive];
    const [[totals]] = await db.query(
      `SELECT (SELECT COUNT(*) FROM users WHERE role = 'user') AS members,
              (SELECT COUNT(*) FROM users WHERE role = 'user' AND membership_expires_at > UTC_TIMESTAMP()) AS activeMembers,
              (SELECT COUNT(*) FROM users WHERE suspended_at IS NOT NULL) AS suspended,
              (SELECT COUNT(*) FROM withdrawals WHERE status = 'pending_review') AS pendingWithdrawals,
              (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status = 'pending_review' AND currency = 'USDT') AS pendingWithdrawalsAmount,
              (SELECT COALESCE(SUM(available),0) FROM balances) AS memberBalances`,
    );
    const periodSql = `SELECT (SELECT COUNT(*) FROM users WHERE role = 'user' AND created_at >= ? AND created_at < ?) AS newMembers,
              (SELECT COUNT(*) FROM purchases WHERE kind = 'membership' AND created_at >= ? AND created_at < ?) AS memberships,
              (SELECT COALESCE(SUM(price),0) FROM purchases WHERE kind = 'membership' AND created_at >= ? AND created_at < ?) AS membershipRevenue,
              (SELECT COALESCE(SUM(quantity),0) FROM purchases WHERE kind = 'extra_runs' AND created_at >= ? AND created_at < ?) AS extraRunsSold,
              (SELECT COALESCE(SUM(price),0) FROM purchases WHERE kind = 'extra_runs' AND created_at >= ? AND created_at < ?) AS extraRunRevenue,
              (SELECT COALESCE(SUM(amount),0) FROM commissions WHERE created_at >= ? AND created_at < ?) AS commissions,
              (SELECT COUNT(*) FROM commissions WHERE created_at >= ? AND created_at < ?) AS commissionPayouts,
              (SELECT COALESCE(SUM(amount),0) FROM deposits WHERE created_at >= ? AND created_at < ?) AS deposits,
              (SELECT COUNT(*) FROM deposits WHERE created_at >= ? AND created_at < ?) AS depositCount,
              (SELECT COALESCE(SUM(net_amount),0) FROM withdrawals WHERE status = 'sent' AND currency = 'USDT' AND sent_at >= ? AND sent_at < ?) AS withdrawalsPaid,
              (SELECT COUNT(*) FROM withdrawals WHERE status = 'sent' AND currency = 'USDT' AND sent_at >= ? AND sent_at < ?) AS withdrawalsPaidCount,
              (SELECT COALESCE(SUM(fee),0) FROM withdrawals WHERE status = 'sent' AND currency = 'USDT' AND sent_at >= ? AND sent_at < ?) AS withdrawalFees`;
    const [[period]] = await db.query(
      periodSql,
      // Every subquery filters on one [from, to) range, so repeat the pair once per subquery.
      Array(periodSql.match(/\?/g).length / 2).fill(args).flat(),
    );
    // Revenue = everything members paid the platform: memberships + extra runs + withdrawal fees.
    const revenue = toUnits(period.membershipRevenue) + toUnits(period.extraRunRevenue) + toUnits(period.withdrawalFees);
    const net = revenue - toUnits(period.commissions);
    const [daily] = await db.query(
      `SELECT DATE(created_at) AS day,
              SUM(kind = 'membership') AS memberships, SUM(CASE WHEN kind = 'extra_runs' THEN quantity ELSE 0 END) AS extraRuns,
              SUM(price) AS revenue, SUM(commission_total) AS commissions
         FROM purchases WHERE created_at >= ? AND created_at < ? GROUP BY DATE(created_at) ORDER BY day`,
      args,
    );
    return {
      range: r.label, totals, period: { ...period, revenue: fromUnits(revenue), net: fromUnits(net) }, daily,
      payout: await payoutStatus(db), treasury: await currentTreasury(db), deposits: await depositStatus(db, Date.now(), { expectAlli: !!cfg.chain.alliAddress }),
      // ALLI across the system: deposited, withdrawn, held by members, swept (services/alliReport.js).
      alli: await alliReport(db, r),
    };
  });

  // ======================= Executive reports =======================
  // One page each: RUN, the Garden, and the money (what is owed to members against what the system holds).
  app.get('/reports/run', need('finance.view'), async () => runReport(db));
  app.get('/reports/garden', need('garden.view'), async () => gardenReport(db));
  app.get('/reports/finance', need('finance.view'), async () => financeReport(db));
  app.get('/members/tiers', need('members.view'), async () => membersByTier(db));

  // ======================= Members =======================
  // The Members search: the list and "everyone matching this search" in bulk grants use the same filter.
  const goldDirects = async () => (await currentSettings(db)).config.goldDirectReferrals;
  const TIERS = ['leather', 'silver', 'gold'];
  const memberFilter = (query, gold = 5) => {
    const q = String(query.q ?? '').trim();
    const status = query.status;
    const where = ["u.role = 'user'"];
    const args = [];
    if (q) { where.push('(u.email LIKE ? OR u.username LIKE ? OR u.deposit_address = ?)'); args.push(like(q), like(q), q); }
    if (status === 'active') where.push('u.membership_expires_at > UTC_TIMESTAMP() AND u.suspended_at IS NULL');
    if (status === 'inactive') where.push('(u.membership_expires_at IS NULL OR u.membership_expires_at <= UTC_TIMESTAMP()) AND u.suspended_at IS NULL');
    if (status === 'suspended') where.push('u.suspended_at IS NOT NULL');
    if (query.from || query.to) {
      const r = dateRange(query, 3650);
      where.push('u.created_at >= ? AND u.created_at < ?'); args.push(r.from, r.toExclusive);
    }
    // The shoe tier the member runs with now (shoes.js), worked out in SQL so it can be filtered and sorted on.
    if (TIERS.includes(query.tier)) { where.push(`${TIER_RANK_SQL} = ?`); args.push(...tierRankArgs(new Date(), gold), TIERS.indexOf(query.tier)); }
    return { where, args };
  };
  // Every column of the Members table sorts both ways (`<column>_asc` / `<column>_desc`); newest first by default.
  const SORT_COLUMNS = {
    registered: 'u.id', tier: 'tier_rank', email: 'email', username: 'username', status: 'membership_expires_at', expires: 'membership_expires_at',
    runs: 'run_cycles', directs: 'directs', usdt: 'balance', alli: 'alli_balance', staked: 'alli_staked', alli_total: 'alli_total',
  };
  const MEMBER_SORTS = { newest: 'u.id DESC', oldest: 'u.id ASC', alli_desc: 'alli_total DESC, u.id DESC', usdt_desc: 'balance DESC, u.id DESC' };
  for (const [key, col] of Object.entries(SORT_COLUMNS)) {
    for (const dir of ['asc', 'desc']) MEMBER_SORTS[`${key}_${dir}`] = col === 'u.id' ? `u.id ${dir.toUpperCase()}` : `${col} IS NULL, ${col} ${dir.toUpperCase()}, u.id DESC`;
  }

  app.get('/members', need('members.view'), async (req) => {
    const gold = await goldDirects();
    const { where, args } = memberFilter(req.query, gold);
    const p = page(req.query);
    const order = MEMBER_SORTS[req.query.sort] ?? MEMBER_SORTS.newest;
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM users u WHERE ${where.join(' AND ')}`, args);
    const [rows] = await db.query(
      `SELECT * FROM (
         SELECT u.id, u.email, u.username, u.membership_expires_at, u.run_cycles, u.created_at, u.suspended_at, u.shoe_tier,
                s.username AS sponsor, s.email AS sponsor_email, b.available AS balance, u.alli_balance,
                (SELECT COUNT(*) FROM users d WHERE d.sponsor_id = u.id) AS directs,
                ${TIER_RANK_SQL} AS tier_rank,
                (SELECT COALESCE(SUM(g.alli_returned_on_sale), 0) FROM garden_stakes g WHERE g.user_id = u.id AND g.status = 'active') AS alli_staked,
                u.alli_balance + (SELECT COALESCE(SUM(g.alli_returned_on_sale), 0) FROM garden_stakes g WHERE g.user_id = u.id AND g.status = 'active') AS alli_total
           FROM users u LEFT JOIN users s ON s.id = u.sponsor_id LEFT JOIN balances b ON b.user_id = u.id
          WHERE ${where.join(' AND ')}) x
        ORDER BY ${order.replace(/u\.id/g, 'id')} LIMIT ? OFFSET ?`,
      [...tierRankArgs(new Date(), gold), ...args, PAGE_SIZE, (p - 1) * PAGE_SIZE],
    );
    return { rows: rows.map((r) => ({ ...r, tier: TIERS[Number(r.tier_rank)] ?? 'leather' })), total, page: p, pageSize: PAGE_SIZE };
  });

  app.get('/members/:id', need('members.view'), async (req) => {
    const id = Number(req.params.id);
    const [[u]] = await db.query(
      `SELECT u.id, u.email, u.username, u.role, u.membership_expires_at, u.run_cycles, u.stars, u.shoe_tier, u.step_carry, u.alli_balance,
              u.created_at, u.deposit_address, u.wallet_address,
              u.suspended_at, u.suspended_reason, u.legacy, u.sponsor_source, b.available AS balance,
              u.password_hash IS NOT NULL AS has_password,
              u.pw_failed_count, u.pw_locked_until, (u.pw_locked_until > UTC_TIMESTAMP()) AS pw_locked
         FROM users u LEFT JOIN balances b ON b.user_id = u.id WHERE u.id = ?`, [id],
    );
    if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    const [generations] = await db.query(
      `WITH RECURSIVE t AS (SELECT id, 1 AS g FROM users WHERE sponsor_id = ?
         UNION ALL SELECT x.id, t.g + 1 FROM users x JOIN t ON x.sponsor_id = t.id WHERE t.g < 4)
       SELECT g AS generation, COUNT(*) AS members FROM t GROUP BY g ORDER BY g`, [id],
    );
    const [ledger] = await db.query('SELECT id, amount, kind, ref_type, ref_id, created_at FROM ledger_entries WHERE user_id = ? ORDER BY id DESC LIMIT 100', [id]);
    const [withdrawals] = await db.query('SELECT id, currency, to_address, amount, net_amount, status, tx_hash, created_at FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 50', [id]);
    // Member-to-member transfers, both directions: who sent to whom, in which currency, and the note they left.
    const [transfers] = await db.query(
      `SELECT t.id, t.currency, t.amount, t.note, t.created_at, t.from_user_id, t.to_user_id,
              f.username AS from_username, u.username AS to_username
         FROM transfers t JOIN users f ON f.id = t.from_user_id JOIN users u ON u.id = t.to_user_id
        WHERE t.from_user_id = ? OR t.to_user_id = ? ORDER BY t.id DESC LIMIT 50`, [id, id],
    );
    const [[sums]] = await db.query(
      `SELECT (SELECT COALESCE(SUM(amount),0) FROM deposits WHERE user_id = ?) AS deposited,
              (SELECT COALESCE(SUM(amount),0) FROM commissions WHERE beneficiary_id = ?) AS commissionsEarned,
              (SELECT COALESCE(SUM(net_amount),0) FROM withdrawals WHERE user_id = ? AND currency = 'USDT' AND status = 'sent') AS withdrawn,
              (SELECT COUNT(*) FROM purchases WHERE user_id = ? AND kind = 'membership') AS memberships,
              (SELECT COALESCE(SUM(quantity),0) FROM purchases WHERE user_id = ? AND kind = 'extra_runs') AS extraRunsBought,
              (SELECT COALESCE(SUM(amount),0) FROM alli_deposits WHERE user_id = ?) AS alliDeposited`, [id, id, id, id, id, id],
    );
    const runCycleEntries = await staffRunCycleHistory(db, id, 100);
    const starEntries = await staffStarHistory(db, id, 100);
    const [[legacy]] = await db.query('SELECT id, email, alli_balance, usdt_balance, tier, claimed_at FROM legacy_members WHERE claimed_user_id = ?', [id]);
    const [sponsorChanges] = await db.query(
      `SELECT c.id, c.source, c.reason, c.created_at, f.username AS from_sponsor, t.username AS to_sponsor, COALESCE(a.display_name, a.email) AS actor
         FROM sponsor_changes c LEFT JOIN users f ON f.id = c.from_sponsor_id LEFT JOIN users t ON t.id = c.to_sponsor_id
         LEFT JOIN users a ON a.id = c.actor_id WHERE c.user_id = ? ORDER BY c.id DESC LIMIT 20`, [id],
    );
    // The tier the member runs with now: the stored one (set by staff) is a floor; a membership and referrals add to it.
    const shoe = await shoeTierOf(db, u, (await currentSettings(db)).config);
    return {
      member: u, upline: await upline(db, id, 4), generations, totals: sums, ledger, withdrawals, transfers, runCycleEntries, starEntries,
      legacy: legacy ?? null, sponsorChanges, shoe,
      // ALLI: totals by source and history, and what the member holds on chain (own wallet, deposit address).
      alli: await memberAlli(db, id),
      onChain: await onChainAlli(ctx.chainReader, { walletAddress: u.wallet_address, depositAddress: u.deposit_address }),
    };
  });

  // A deposit the watcher did not credit (for example ALLI sent before the watcher looked for ALLI), credited from its
  // transaction hash: { txHash, confirm }. Without confirm it only shows what it would credit. Safe to repeat: a deposit
  // is credited once per transaction and log, so the watcher skips it later.
  app.post('/deposits/credit-tx', need('deposits.credit'), async (req) => {
    if (!ctx.chainReader) throw Object.assign(new Error('BSC_RPC_URL is not set on the web server, so it cannot read the transaction.'), { statusCode: 409 });
    const confirm = req.body?.confirm === true;
    const r = await creditDepositTx({ db, provider: ctx.chainReader.provider, chain: cfg.chain, txHash: String(req.body?.txHash ?? '').trim(), confirm, actorId: req.user.id });
    return { ...r, confirm };
  });

  app.post('/members/:id/suspend', need('members.manage'), async (req) => setSuspended(ctx, req.user, {
    id: Number(req.params.id), suspended: true, reason: req.body?.reason, ip: req.ip,
  }));
  app.post('/members/:id/restore', need('members.manage'), async (req) => setSuspended(ctx, req.user, {
    id: Number(req.params.id), suspended: false, ip: req.ip,
  }));

  // Manual balance correction: superadmin only, reason required, fully audited.
  app.post('/members/:id/adjust', need('superadmin'), async (req) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason) throw new ValidationError('Give a reason for the adjustment');
    let amount;
    try { amount = toUnits(req.body?.amount); } catch { throw new ValidationError('Enter an amount, e.g. 10 or -10'); }
    if (amount === 0n) throw new ValidationError('Amount cannot be zero');
    await withTx(db, (conn) => post(conn, { userId: id, amount, kind: 'adjustment', refType: 'admin', refId: req.user.id }));
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'member.adjust_balance', details: { userId: id, amount: fromUnits(amount), reason } });
    return { ok: true };
  });

  // Manual run-cycle change: needs the members.run_cycles permission, reason required, fully audited.
  // Sent as an amount to add or remove (not "set to N") so it can never wipe out cycles the member bought a moment
  // ago. `expected` is the count the admin saw; if it no longer matches, the change is refused.
  app.post('/members/:id/run-cycles', need('members.run_cycles'), async (req) => {
    const b = req.body ?? {};
    const r = await adjustRunCycles(ctx, req.user, {
      userId: Number(req.params.id), change: b.change, reason: b.reason, note: b.note, expected: b.expected, ip: req.ip,
    });
    return { ok: true, ...r };
  });

  // Bulk run cycles: the same number given to many members at once, either the ones ticked in the list (`userIds`) or
  // everyone matching a Members search (`filter`: q, status, from, to). `dryRun: true` only counts who would get them, for
  // the confirm dialog. The Idempotency-Key header (one per dialog) makes a double click or a retry give nothing twice.
  app.post('/run-cycles/bulk', need('members.run_cycles'), async (req) => {
    const b = req.body ?? {};
    let userIds = b.userIds;
    let target = { by: 'selected', count: Array.isArray(userIds) ? userIds.length : 0 };
    if (b.filter && typeof b.filter === 'object') {
      const f = { q: b.filter.q ?? '', status: b.filter.status ?? '', from: b.filter.from ?? '', to: b.filter.to ?? '', tier: b.filter.tier ?? '' };
      const { where, args } = memberFilter(f, await goldDirects());
      const [rows] = await db.query(`SELECT u.id FROM users u WHERE ${where.join(' AND ')} ORDER BY u.id LIMIT ?`, [...args, MAX_BULK_MEMBERS + 1]);
      if (rows.length > MAX_BULK_MEMBERS) throw new ValidationError(`That search matches more than ${MAX_BULK_MEMBERS} members; narrow it down`);
      userIds = rows.map((r) => r.id);
      target = { by: 'filter', filter: f };
    }
    const key = req.headers['idempotency-key'];
    return bulkGiveRunCycles(ctx, req.user, {
      userIds, change: b.change, reason: b.reason, note: b.note, target, dryRun: b.dryRun === true,
      idempotencyKey: typeof key === 'string' ? key : null, ip: req.ip,
    });
  });

  // Manual star change: same shape and safeguards as run cycles (a signed change, optional `expected`, reason required,
  // limited per change, audited). Stars are not money: no ledger entry, no commission.
  app.post('/members/:id/stars', need('members.stars'), async (req) => {
    const b = req.body ?? {};
    const r = await adjustStars(ctx, req.user, {
      userId: Number(req.params.id), change: b.change, reason: b.reason, note: b.note, expected: b.expected, ip: req.ip,
    });
    return { ok: true, ...r };
  });

  // The member's shoe tier (leather, silver or gold), which sets their step rewards and the run cycles a renewal adds.
  // Reason required, audited. A run already under way keeps the rules it started with.
  app.post('/members/:id/shoe-tier', need('members.manage'), async (req) => {
    const id = Number(req.params.id);
    const tier = req.body?.tier;
    const reason = String(req.body?.reason ?? '').trim();
    if (!SHOE_TIERS.includes(tier)) throw new ValidationError(`Choose a shoe tier: ${SHOE_TIERS.join(', ')}`);
    if (!reason) throw new ValidationError('Give a reason for the change');
    if (reason.length > 300) throw new ValidationError('Reason must be at most 300 characters');
    const before = await withTx(db, async (conn) => {
      const [[u]] = await conn.query('SELECT id, shoe_tier FROM users WHERE id = ? FOR UPDATE', [id]);
      if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
      await conn.query('UPDATE users SET shoe_tier = ? WHERE id = ?', [tier, id]);
      return u.shoe_tier;
    });
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'member.shoe_tier', details: { userId: id, before, after: tier, reason } });
    return { ok: true, before, after: tier };
  });

  // Password help. Two separate things, because they answer two different support requests:
  //  - Unlock: forget the wrong-password count and any lock, so the member can try their own password again. Enough
  //    when someone locked themselves out with typos. No password is changed.
  //  - Reset: remove the password entirely and sign the member out everywhere. They then sign in with an emailed code
  //    and choose a new one. The member is never signed out by staff switching to a password nobody knows: staff never
  //    see or set a new password, so nobody but the member can sign in with it afterwards.
  // Both are members.manage (the permission that suspends an account) and both are audited.
  app.post('/members/:id/password-unlock', need('members.manage'), async (req) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason ?? '').trim().slice(0, 300);
    const [[u]] = await db.query('SELECT id, pw_failed_count, pw_locked_until FROM users WHERE id = ?', [id]);
    if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    await db.query('UPDATE users SET pw_failed_count = 0, pw_locked_until = NULL WHERE id = ?', [id]);
    await audit(db, {
      actorId: req.user.id, ip: req.ip, action: 'member.password_unlock',
      details: { userId: id, wasLocked: !!u.pw_locked_until, failures: u.pw_failed_count, reason },
    });
    return { ok: true, wasLocked: !!u.pw_locked_until, failures: u.pw_failed_count };
  });
  app.post('/members/:id/password-reset', need('members.manage'), async (req) => {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason ?? '').trim().slice(0, 300);
    if (!reason) throw new ValidationError('Give a reason for the reset');
    const [[u]] = await db.query('SELECT id, password_hash FROM users WHERE id = ?', [id]);
    if (!u) throw Object.assign(new Error('Member not found'), { statusCode: 404 });
    if (!u.password_hash) throw new ValidationError('This member has no password to remove: they sign in with an emailed code.');
    const sessions = await withTx(db, async (conn) => {
      await conn.query('UPDATE users SET password_hash = NULL, pw_failed_count = 0, pw_locked_until = NULL WHERE id = ?', [id]);
      const [r] = await conn.query('DELETE FROM sessions WHERE user_id = ?', [id]);
      return r.affectedRows ?? 0;
    });
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'member.password_reset', details: { userId: id, sessionsEnded: sessions, reason } });
    return { ok: true, sessionsEnded: sessions };
  });

  // ======================= Sponsor and generations =======================
  // Who is under a member, generation by generation, with each one's current sponsor: the list "Change user in
  // generations" starts from. `?generation=2` narrows it; `Member generations` in the drawer has the counts.
  app.get('/members/:id/team', need('members.view'), async (req) => teamByGeneration(db, Number(req.params.id), {
    generation: req.query.generation ?? null,
  }));
  // Moving ONE member under a new sponsor: { toUserId, reason }. Their own team stays under them and moves with them.
  // Without `apply: true` it only reports what would change: who earns from their purchases before and after.
  // A sponsor from the member's own team is refused (it would make a loop), as is the same person and a member already
  // under that sponsor. Applying is members.manage: it changes who earns commission on that member's future purchases.
  // Already-paid commission stays where it was paid. Recorded in sponsor_changes (the member's "Sponsor changes") and
  // the audit log.
  app.post('/members/:id/sponsor', need('members.view'), async (req) => {
    const b = req.body ?? {};
    const apply = b.apply === true;
    // Reading is members.view; changing needs members.manage, the same permission that suspends an account.
    if (apply && !can(req.user, 'members.manage')) {
      throw Object.assign(new Error('You do not have permission for this'), { statusCode: 403 });
    }
    return changeSponsorById(ctx, {
      userId: Number(req.params.id), toUserId: Number(b.toUserId), reason: b.reason, apply, actorId: req.user.id,
      via: apply ? `back office (${req.user.email})` : undefined,
    });
  });

  // ======================= Default sponsor =======================
  app.get('/sponsor', need('members.view'), async () => sponsorOverview(db));
  // Places every member who has no sponsor under the default sponsor. `dryRun: true` only counts. Superadmin: it
  // changes who earns commission on those members' future purchases.
  app.post('/sponsor/place-unsponsored', need('superadmin'), async (req) => placeUnsponsored(ctx, req.user, {
    dryRun: req.body?.dryRun === true, ip: req.ip,
  }));

  // ======================= Old AURA RUN accounts =======================
  const legacyPerm = need('members.legacy');
  app.get('/legacy', legacyPerm, async () => legacyOverview(db));
  // The notice that leads members to the "Were you an AURA RUN member?" step: how many would get it, and a one-time
  // send to every member who never answered it (members already sent it are skipped).
  app.get('/legacy/notify-unanswered', legacyPerm, async () => unansweredLegacyCount(db));
  app.post('/legacy/notify-unanswered', legacyPerm, async (req) => notifyUnansweredLegacy(ctx, req.user, { ip: req.ip }));
  // The archive file from the console script. Large (every profile's page text rides along), hence the body limit.
  app.post('/legacy/import', { ...legacyPerm, bodyLimit: 200 * 1024 * 1024 }, async (req) => importArchive(ctx, req.user, req.body?.archive, {
    fileName: req.body?.fileName, ip: req.ip,
  }));
  app.get('/legacy/archive', legacyPerm, async (req) => searchArchive(db, req.query));
  app.get('/legacy/archive/:id', legacyPerm, async (req) => archiveMember(db, Number(req.params.id)));
  app.get('/legacy/requests', legacyPerm, async (req) => listRequests(db, req.query));
  app.get('/legacy/requests/:id', legacyPerm, async (req) => getRequest(db, Number(req.params.id)));
  app.post('/legacy/requests/:id/messages', legacyPerm, async (req) => staffLegacyMessage(ctx, req.user, Number(req.params.id), {
    body: req.body?.body, needsInfo: req.body?.needsInfo !== false, ip: req.ip,
  }));
  // One click: move the request's matched old account with everything on; the note is written from the match.
  // { legacyId } (optional) must be the match staff were shown.
  app.post('/legacy/requests/:id/approve', legacyPerm, async (req) => approveRequest(ctx, req.user, Number(req.params.id), {
    legacyId: req.body?.legacyId ?? null, ip: req.ip,
  }));
  // Every open request whose match is certain. { dryRun: true } only counts them.
  app.post('/legacy/requests/approve-certain', legacyPerm, async (req) => approveCertain(ctx, req.user, {
    dryRun: req.body?.dryRun === true, ip: req.ip,
  }));
  // The ready-made message asking the member for details, sent as a staff message that waits for their answer.
  app.post('/legacy/requests/:id/ask-details', legacyPerm, async (req) => staffLegacyMessage(ctx, req.user, Number(req.params.id), {
    body: ASK_DETAILS, needsInfo: true, ip: req.ip,
  }));
  app.post('/legacy/requests/:id/reject', legacyPerm, async (req) => rejectRequest(ctx, req.user, Number(req.params.id), {
    reason: req.body?.reason, ip: req.ip,
  }));
  // Members not under their old AURA RUN sponsor although that sponsor is here now (see findSponsorRepairs), and
  // putting them back. Applying is superadmin only: it changes who earns commission on their future purchases.
  app.get('/legacy/sponsor-repairs', legacyPerm, async () => repairOldSponsors(ctx, null, { dryRun: true }));
  app.post('/legacy/sponsor-repairs', need('superadmin'), async (req) => repairOldSponsors(ctx, req.user, { ip: req.ip }));
  // What moving an old account to a member would do. { userId, legacyId }.
  app.post('/legacy/preview', legacyPerm, async (req) => previewApply(db, { userId: Number(req.body?.userId), legacyId: Number(req.body?.legacyId) }));
  // Moves it: { userId, legacyId, requestId?, options: { tier, sponsor, downline, incomplete }, note }. Old balances
  // never move. Once per old account and once per member; a second click is refused (409).
  app.post('/legacy/apply', legacyPerm, async (req) => {
    const b = req.body ?? {};
    const note = String(b.note ?? '').trim();
    // The note is optional: without one, the move records who made it.
    const opts = {};
    for (const k of ['tier', 'sponsor', 'downline']) if (b.options && k in b.options) opts[k] = b.options[k] !== false;
    if (b.requestId) {
      const [[r]] = await db.query('SELECT user_id, status FROM legacy_requests WHERE id = ?', [Number(b.requestId)]);
      if (!r || Number(r.user_id) !== Number(b.userId)) throw new ValidationError('That request belongs to another member');
      if (!['open', 'needs_info'].includes(r.status)) throw new ValidationError('That request is already closed');
    }
    return applyLegacy(ctx, req.user, {
      userId: Number(b.userId), legacyId: Number(b.legacyId), requestId: b.requestId ? Number(b.requestId) : null, options: opts,
      note: note || `Moved by ${req.user.email}`, ip: req.ip,
    });
  });

  // ======================= Commissions =======================
  const COMMISSION_SORTS = {
    date: 'c.created_at', beneficiary: "COALESCE(NULLIF(ben.username, ''), ben.email)", source: "COALESCE(NULLIF(buyer.username, ''), buyer.email)",
    purchase: 'p.price', gen: 'c.generation', amount: 'c.amount',
  };
  app.get('/commissions', need('finance.view'), async (req) => {
    const r = dateRange(req.query);
    const where = ['c.created_at >= ? AND c.created_at < ?'];
    const args = [r.from, r.toExclusive];
    const gen = Number.parseInt(req.query.generation, 10);
    if (gen > 0) { where.push('c.generation = ?'); args.push(gen); }
    const q = String(req.query.q ?? '').trim();
    if (q) { where.push('(ben.email LIKE ? OR ben.username LIKE ? OR buyer.email LIKE ? OR buyer.username LIKE ?)'); args.push(like(q), like(q), like(q), like(q)); }
    const from = `FROM commissions c JOIN users ben ON ben.id = c.beneficiary_id
                  JOIN purchases p ON p.id = c.purchase_id JOIN users buyer ON buyer.id = p.user_id
                  LEFT JOIN users rf ON rf.id = c.rolled_from_id
                 WHERE ${where.join(' AND ')}`;
    const p = page(req.query);
    const [[agg]] = await db.query(`SELECT COUNT(*) AS total, COALESCE(SUM(c.amount),0) AS amount ${from}`, args);
    const [rows] = await db.query(
      `SELECT c.id, c.created_at, c.generation, c.amount, c.rule, ben.id AS beneficiary_id, ben.email AS beneficiary_email,
              ben.username AS beneficiary, buyer.email AS source_email, buyer.username AS source, p.price, p.kind AS purchase_kind, p.quantity,
              rf.email AS rolled_from_email, rf.username AS rolled_from
         ${from} ORDER BY ${orderBy(req.query.sort, COMMISSION_SORTS, { id: 'c.id', fallback: 'c.id DESC' })} LIMIT ? OFFSET ?`,
      [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE],
    );
    return { rows, total: agg.total, amount: agg.amount, page: p, pageSize: PAGE_SIZE, range: r.label };
  });

  // ======================= Withdrawals =======================
  const W_STATUSES = ['pending_review', 'approved', 'sending', 'sent', 'failed', 'rejected', 'cancelled'];
  const WITHDRAWAL_SORTS = {
    requested: 'w.created_at', member: "COALESCE(NULLIF(u.username, ''), u.email)", amount: ['w.currency', 'w.amount'], fee: ['w.currency', 'w.fee'], sends: ['w.currency', 'w.net_amount'],
    deposited: '(SELECT COALESCE(SUM(d.amount), 0) FROM deposits d WHERE d.user_id = w.user_id)',
    commissions: '(SELECT COALESCE(SUM(c.amount), 0) FROM commissions c WHERE c.beneficiary_id = w.user_id)',
    balance: ['w.currency', "IF(w.currency = 'ALLI', u.alli_balance, b.available)"],
  };
  app.get('/withdrawals', {
    preHandler: async (req, reply) => {
      await app.requireStaff(null)(req, reply);
      if (!reply.sent && !['withdrawals.process', 'finance.view'].some((p) => permissionsOf(req.user).includes(p))) {
        return reply.code(403).send({ error: 'You do not have permission for this' });
      }
    },
  }, async (req) => {
    const status = W_STATUSES.includes(req.query.status) ? req.query.status : 'pending_review';
    const q = String(req.query.q ?? '').trim();
    const where = ['w.status = ?'];
    const args = [status];
    if (q) { where.push('(u.email LIKE ? OR u.username LIKE ? OR w.to_address = ? OR w.tx_hash = ?)'); args.push(like(q), like(q), q, q.toLowerCase()); }
    const p = page(req.query);
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE ${where.join(' AND ')}`, args);
    const [rows] = await db.query(
      `SELECT w.id, w.user_id, w.currency, w.to_address, w.amount, w.fee, w.net_amount, w.status, w.reason, w.tx_hash, w.error,
              w.created_at, w.reviewed_at, w.sent_at, u.email, u.username, b.available AS balance_now, u.alli_balance AS alli_now,
              (SELECT COUNT(*) FROM purchases pu WHERE pu.user_id = w.user_id AND pu.kind = 'membership') AS memberships_bought, u.membership_expires_at,
              r.email AS reviewed_by,
              (SELECT COALESCE(SUM(amount),0) FROM deposits d WHERE d.user_id = w.user_id) AS total_deposited,
              (SELECT COALESCE(SUM(amount),0) FROM commissions c WHERE c.beneficiary_id = w.user_id) AS total_commissions
         FROM withdrawals w JOIN users u ON u.id = w.user_id
         LEFT JOIN balances b ON b.user_id = w.user_id LEFT JOIN users r ON r.id = w.reviewed_by
        WHERE ${where.join(' AND ')} ORDER BY ${orderBy(req.query.sort, WITHDRAWAL_SORTS, { id: 'w.id', fallback: `w.id ${['pending_review', 'approved'].includes(status) ? 'ASC' : 'DESC'}` })} LIMIT ? OFFSET ?`,
      [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE],
    );
    return { rows, total, page: p, pageSize: PAGE_SIZE };
  });

  app.post('/withdrawals/approve', need('withdrawals.process'), async (req) => approveWithdrawals(ctx, req.user, {
    ids: req.body?.ids, ip: req.ip,
  }));
  app.post('/withdrawals/:id/reject', need('withdrawals.process'), async (req) => rejectWithdrawal(ctx, req.user, {
    id: Number(req.params.id), reason: req.body?.reason, ip: req.ip,
  }));

  // ======================= Garden =======================
  // A planting names its member by id, or by email or username (what staff have in front of them).
  const memberIdOf = async (conn, body) => {
    if (body?.userId) return Number(body.userId);
    const who = String(body?.member ?? '').trim().replace(/^@/, '');
    if (!who) throw new ValidationError('Enter the member (email or username)');
    const [[u]] = await conn.query('SELECT id FROM users WHERE email = ? OR username = ? LIMIT 1', [who.toLowerCase(), who]);
    if (!u) throw new ValidationError(`No member found for ${who}`);
    return Number(u.id);
  };
  // The settings (share, split, prices, lock, commission) are saved through /settings. These are the trees and the pools.
  app.get('/garden/trees', need('garden.view'), async (req) => adminTrees(db, {
    status: req.query.status || null, tree: req.query.tree || null, q: req.query.q || null, sort: req.query.sort, page: page(req.query), pageSize: PAGE_SIZE,
  }));
  app.get('/garden/pools', need('garden.view'), async () => adminPools(db));
  app.post('/garden/dry-run', need('garden.view'), async (req) => dryRun(db, { price: req.body?.price, commission: req.body?.commission ?? '0' }));
  app.post('/garden/plant', need('garden.plant'), async (req) => plantForMember(ctx, req.user, {
    pool: req.body?.pool, userId: await memberIdOf(db, req.body), seeds: req.body?.seeds, alliAmount: req.body?.alliAmount || null,
    lockUntil: req.body?.lockUntil || null, otcRef: req.body?.otcRef,
    reason: req.body?.reason, note: req.body?.note, ip: req.ip,
  }));
  // Each pool's whitelist: who may stake there when the pool is set to whitelist only.
  app.get('/garden/members/search', need('garden.view'), async (req) => searchMembers(db, { q: req.query.q, pool: req.query.pool || null }));
  app.get('/garden/whitelist', need('garden.view'), async (req) => listWhitelist(db, { pool: req.query.pool }));
  app.post('/garden/whitelist', need('garden.whitelist'), async (req) => addToWhitelist(ctx, req.user, {
    pool: req.body?.pool, userId: await memberIdOf(db, req.body), note: req.body?.note, ip: req.ip,
  }));
  app.delete('/garden/whitelist/:pool/:userId', need('garden.whitelist'), async (req) => removeFromWhitelist(ctx, req.user, {
    pool: req.params.pool, userId: Number(req.params.userId), ip: req.ip,
  }));
  app.post('/garden/plant/:id/approve', need('garden.approve'), async (req) => approvePlant(ctx, req.user, Number(req.params.id), { ip: req.ip }));
  app.post('/garden/plant/:id/reject', need('garden.approve'), async (req) => rejectPlant(ctx, req.user, Number(req.params.id), { reason: req.body?.reason, ip: req.ip }));
  app.post('/garden/trees/:id/correct', need('garden.approve'), async (req) => correctTrees(ctx, req.user, Number(req.params.id), {
    seeds: req.body?.seeds, perTree: req.body?.perTree, expected: req.body?.expected ?? {}, noRefund: req.body?.noRefund === true, preview: req.body?.preview === true, reason: req.body?.reason, ip: req.ip,
  }));
  // Buying trees back: tell the holders, then refund them. One staff member does both.
  app.get('/garden/buybacks', need('garden.buyback'), async () => listBuybacks(db));
  app.get('/garden/buybacks/preview', need('garden.buyback'), async (req) => previewBuyback(db, { pool: req.query.pool }));
  app.post('/garden/buybacks', need('garden.buyback'), async (req) => noticeBuyback(ctx, req.user, {
    pool: req.body?.pool, userIds: req.body?.userIds ?? null, title: req.body?.title, body: req.body?.body, reason: req.body?.reason, ip: req.ip,
  }));
  app.post('/garden/buybacks/:id/refund', need('garden.buyback'), async (req) => refundBuyback(ctx, req.user, Number(req.params.id), { expected: req.body?.expected, ip: req.ip }));
  app.post('/garden/buybacks/:id/cancel', need('garden.buyback'), async (req) => cancelBuyback(ctx, req.user, Number(req.params.id), { ip: req.ip }));

  // ======================= Settings =======================
  app.get('/settings', need(null), async () => ({ ...(await currentSettings(db)), alliEnabled: !!cfg.chain.alliAddress }));

  app.put('/settings', need(null), async (req) => {
    const incoming = req.body?.config;
    if (!incoming || typeof incoming !== 'object') throw new ValidationError('config is required');
    const { config: current } = await currentSettings(db);
    const merged = { ...current, ...incoming };
    const changed = Object.keys(merged).filter((k) => JSON.stringify(merged[k]) !== JSON.stringify(current[k]));
    const perms = permissionsOf(req.user);
    if (changed.some((k) => COMMISSION_KEYS.includes(k)) && !perms.includes('commission.edit')) {
      throw Object.assign(new Error('You do not have permission to change prices or commissions'), { statusCode: 403 });
    }
    if (changed.some((k) => !COMMISSION_KEYS.includes(k)) && !perms.includes('settings.edit')) {
      throw Object.assign(new Error('You do not have permission to change system settings'), { statusCode: 403 });
    }
    if (!changed.length) return currentSettings(db);
    // The default sponsor must be someone who exists, or sign-ups would quietly get no sponsor.
    if (changed.includes('defaultSponsor') && String(merged.defaultSponsor ?? '').trim()) {
      const s = await findUserByUsername(db, String(merged.defaultSponsor).trim());
      if (!s) throw new ValidationError(`No member has the username ${String(merged.defaultSponsor).trim()}`);
      if (s.suspended_at) throw new ValidationError('That member is suspended');
    }
    return saveSettings(db, { config: merged, note: req.body?.note ?? null, actorId: req.user.id, ip: req.ip });
  });

  // The seasonal-theme page: what visitors get today, and every theme with its next two date ranges (and what hides it on
  // some of those days), its standard texts and their limits. Saved through /settings.
  app.get('/season', need(null), async () => {
    const { config } = await currentSettings(db);
    const { siteSeason, siteSeasonUntil, siteSeasonsOff, siteSeasonDates, siteSeasonMessages } = config;
    const today = new Date().toISOString().slice(0, 10);
    const year = Number(today.slice(0, 4));
    // From last year: its New Year and Winter run into this one.
    const coming = [-1, 0, 1, 2].flatMap((n) => seasonCalendar(year + n, siteSeasonDates)).filter((r) => r.to >= today);
    return {
      setting: { siteSeason, siteSeasonUntil, siteSeasonsOff, siteSeasonDates, siteSeasonMessages },
      now: publicSeason(config),
      themes: SEASON_IDS.map((id) => ({
        id,
        name: SEASON_NAMES[id],
        text: SEASON_TEXT[id],
        dates: coming.filter((r) => r.id === id).slice(0, 2)
          .map(({ year: y, from, to, presetFrom, presetTo, custom }) => ({ year: y, from, to, presetFrom, presetTo, custom, hiddenBy: seasonHiddenBy(id, from, to, siteSeasonsOff, siteSeasonDates) })),
      })),
      textMax: SEASON_TEXT_MAX,
      previewUrl: cfg.publicUrl.replace(/\/+$/, ''),
    };
  });

  app.get('/settings/history', need('finance.view'), async () => {
    const [rows] = await db.query(
      `SELECT c.id, c.config, c.note, c.created_at, u.email AS created_by
         FROM config_versions c LEFT JOIN users u ON u.id = c.created_by ORDER BY c.id DESC LIMIT 50`,
    );
    return rows;
  });

  // ======================= Wallets & treasury =======================
  app.get('/wallet', need('wallet.view'), async () => {
    const [[queue]] = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN status = 'approved' THEN net_amount END), 0) AS approved_total,
              COUNT(CASE WHEN status = 'approved' THEN 1 END) AS approved_count,
              COUNT(CASE WHEN status = 'pending_review' THEN 1 END) AS pending_count,
              COUNT(CASE WHEN status = 'sending' THEN 1 END) AS sending_count
         FROM withdrawals`,
    );
    const [[deposits]] = await db.query('SELECT COALESCE(SUM(amount),0) AS unswept, COUNT(*) AS n FROM deposits WHERE swept_at IS NULL');
    const [[alliDeposits]] = await db.query('SELECT COALESCE(SUM(amount),0) AS unswept, COUNT(*) AS n FROM alli_deposits WHERE swept_at IS NULL');
    const { config } = await currentSettings(db);
    return {
      sweeps: await sweepOverview(db), alliDeposits: await recentAlliDeposits(db),
      payout: await payoutStatus(db), queue, unsweptDeposits: deposits, unsweptAlliDeposits: alliDeposits,
      // The hot wallet (key on the server) and the watch-only treasury, as the worker last read them from the chain.
      wallets: await walletsStatus(db), transfers: await listTransfers(db),
      hotWalletAlertBnb: config.hotWalletAlertBnb, alliEnabled: !!cfg.chain.alliAddress,
      treasury: await currentTreasury(db), pendingTreasury: await pendingTreasuryChanges(db),
      treasuryDelayHours: cfg.treasuryChangeDelayHours, usdtAddress: cfg.chain.usdtAddress, chainId: cfg.chain.chainId,
    };
  });
  // Ask the sweeper to sweep deposits now (the worker picks it up within seconds; it does the same as its timer).
  app.post('/sweeps/run', need('superadmin'), async (req) => {
    await requestSweep(db);
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'sweeps.run_now', details: {} });
    return { ok: true };
  });
  // Move funds from the hot wallet to the treasury: superadmin, recent sign-in; always to the current treasury.
  app.post('/hot-wallet/transfers', need('superadmin'), async (req) => requestTransfer(ctx, req.user, {
    token: req.body?.token, amount: req.body?.amount, ip: req.ip,
  }));
  app.post('/hot-wallet/transfers/:id/cancel', need('superadmin'), async (req) => {
    await cancelTransfer(ctx, req.user, req.params.id, req.ip);
    return { ok: true };
  });
  // Kept for API compatibility with the first release.
  app.get('/payout', need('wallet.view'), async () => {
    const [[q]] = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN status = 'approved' THEN net_amount END), 0) AS approved_total,
              COUNT(CASE WHEN status = 'approved' THEN 1 END) AS approved_count,
              COUNT(CASE WHEN status = 'pending_review' THEN 1 END) AS pending_count,
              COUNT(CASE WHEN status = 'sending' THEN 1 END) AS sending_count
         FROM withdrawals`,
    );
    return { wallet: await payoutStatus(db), queue: q };
  });
  app.get('/treasury', need('wallet.view'), async () => ({
    current: await currentTreasury(db), pending: await pendingTreasuryChanges(db), delayHours: cfg.treasuryChangeDelayHours,
  }));
  // The first treasury address, when none is set yet: no signature, the address typed twice, a recent sign-in.
  app.post('/treasury/initial', need('superadmin'), async (req) => ({
    address: await setInitialTreasuryFromAdmin(ctx, req.user, { address: req.body?.address, confirm: req.body?.confirm, ip: req.ip }),
  }));
  app.post('/treasury/challenge', need('superadmin'), async (req) => createTreasuryChallenge(ctx, req.user, req.body?.address));
  app.post('/treasury/change', need('superadmin'), async (req) => requestTreasuryChange(ctx, req.user, {
    nonce: req.body?.nonce, signature: req.body?.signature, ip: req.ip,
  }));
  app.post('/treasury/:id/cancel', need('superadmin'), async (req) => {
    await cancelTreasuryChange(ctx, req.user, Number(req.params.id), req.ip);
    return { ok: true };
  });

  // ======================= Announcements =======================
  app.get('/notifications', need('notifications.send'), async () => listBroadcasts(db));
  app.post('/notifications/preview', need('notifications.send'), async (req) => previewBroadcast(db, {
    audience: req.body?.audience, member: req.body?.member, email: req.body?.email === true,
  }));
  app.post('/notifications', need('notifications.send'), async (req) => sendBroadcast(ctx, req.user, {
    audience: req.body?.audience, member: req.body?.member, title: req.body?.title, body: req.body?.body,
    link: req.body?.link, email: req.body?.email === true, ip: req.ip,
  }));

  // ======================= Staff & roles (superadmin) =======================
  app.get('/staff', need('superadmin'), async () => ({ staff: await listStaff(db), permissions: PERMISSIONS }));
  app.post('/staff', need('superadmin'), async (req) => addStaff(ctx, req.user, {
    email: req.body?.email, role: req.body?.role, permissions: req.body?.permissions ?? [], displayName: req.body?.name, ip: req.ip,
  }));
  app.patch('/staff/:id', need('superadmin'), async (req) => updateStaff(ctx, req.user, {
    id: Number(req.params.id), role: req.body?.role, permissions: req.body?.permissions, ip: req.ip,
  }));
  app.post('/staff/:id/suspend', need('superadmin'), async (req) => setSuspended(ctx, req.user, {
    id: Number(req.params.id), suspended: true, reason: req.body?.reason, ip: req.ip,
  }));
  app.post('/staff/:id/restore', need('superadmin'), async (req) => setSuspended(ctx, req.user, {
    id: Number(req.params.id), suspended: false, ip: req.ip,
  }));

  // ======================= Members' problem reports =======================
  app.get('/issues', need('members.reports'), async (req) =>
    listIssues(db, { status: req.query.status, q: req.query.q, sort: req.query.sort, page: page(req.query), pageSize: PAGE_SIZE }));
  app.get('/issues/:id', need('members.reports'), async (req) =>
    getIssue(db, Number(req.params.id), { withErrors: canSeeErrors(req.user, cfg) }));
  // A picture from a member: served as exactly the image type its bytes say, and never as anything that can run.
  app.get('/issues/:id/screenshot', need('members.reports'), async (req, reply) => {
    const shot = await issueScreenshot(db, Number(req.params.id));
    return reply.header('content-type', shot.type).header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'").header('cache-control', 'private, no-store').send(shot.data);
  });
  app.post('/issues/:id/status', need('members.reports'), async (req) =>
    setIssueStatus(db, req.user, { id: Number(req.params.id), status: req.body?.status, ip: req.ip }));
  app.post('/issues/:id/reply', need('members.reports'), async (req) =>
    replyIssue(db, req.user, { id: Number(req.params.id), body: req.body?.body, ip: req.ip }));

  // ======================= Error log =======================
  // What failed in the web server and the workers (services/errorLog.js). `open` counts unresolved problems, for the menu.
  const ERROR_SORTS = { seen: 'e.last_seen_at', first: 'e.first_seen_at', where: 'e.source', level: 'e.level', times: 'e.occurrences' };
  app.get('/errors', errorViewer, async (req) => {
    const q = req.query;
    const where = ['1 = 1'];
    const args = [];
    if (q.status === 'resolved') where.push('e.resolved_at IS NOT NULL');
    else if (q.status !== 'all') where.push('e.resolved_at IS NULL');
    if (ERROR_SOURCES.includes(q.source)) { where.push('e.source = ?'); args.push(q.source); }
    if (q.level === 'error' || q.level === 'warn') { where.push('e.level = ?'); args.push(q.level); }
    if (q.q) { where.push('(e.message LIKE ? OR e.context LIKE ?)'); args.push(like(q.q), like(q.q)); }
    const p = page(q);
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM error_logs e WHERE ${where.join(' AND ')}`, args);
    const [rows] = await db.query(
      `SELECT e.id, e.source, e.level, e.context, e.message, e.detail, e.occurrences, e.first_seen_at, e.last_seen_at, e.resolved_at,
              u.email AS user, r.email AS resolved_by
         FROM error_logs e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN users r ON r.id = e.resolved_by
        WHERE ${where.join(' AND ')} ORDER BY ${orderBy(q.sort, ERROR_SORTS, { id: 'e.id', fallback: 'e.last_seen_at DESC, e.id DESC' })} LIMIT ? OFFSET ?`,
      [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE],
    );
    const [[{ open }]] = await db.query('SELECT COUNT(*) AS open FROM error_logs WHERE resolved_at IS NULL');
    return { rows, total, open, page: p, pageSize: PAGE_SIZE };
  });
  app.post('/errors/:id/resolve', errorViewer, async (req) => {
    const id = Number(req.params.id);
    const [r] = await db.query('UPDATE error_logs SET resolved_at = UTC_TIMESTAMP(), resolved_by = ? WHERE id = ? AND resolved_at IS NULL', [req.user.id, id]);
    if (!r.affectedRows) throw Object.assign(new Error('That error is not open'), { statusCode: 404 });
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'errors.resolve', details: { errorId: id } });
    return { ok: true };
  });

  // ======================= Audit log =======================
  function auditQuery(q) {
    const r = dateRange(q, 90);
    const where = ['a.created_at >= ? AND a.created_at < ?'];
    const args = [r.from, r.toExclusive];
    if (q.actor) { where.push('u.email LIKE ?'); args.push(like(q.actor)); }
    if (q.action) { where.push('a.action LIKE ?'); args.push(like(q.action)); }
    return { where: where.join(' AND '), args };
  }
  const AUDIT_SORTS = { time: 'a.created_at', admin: 'u.email', action: 'a.action', ip: 'a.ip' };
  app.get('/audit', need('audit.view'), async (req) => {
    const { where, args } = auditQuery(req.query);
    const p = page(req.query);
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE ${where}`, args);
    const [rows] = await db.query(
      `SELECT a.id, a.action, a.details, a.ip, a.created_at, u.email AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE ${where} ORDER BY ${orderBy(req.query.sort, AUDIT_SORTS, { id: 'a.id', fallback: 'a.id DESC' })} LIMIT ? OFFSET ?`,
      [...args, PAGE_SIZE, (p - 1) * PAGE_SIZE],
    );
    return { rows, total, page: p, pageSize: PAGE_SIZE };
  });
  app.get('/audit.csv', need('audit.view'), async (req, reply) => {
    const { where, args } = auditQuery(req.query);
    const [rows] = await db.query(
      `SELECT a.created_at, u.email AS actor, a.action, a.details, a.ip
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id WHERE ${where} ORDER BY a.id DESC LIMIT 50000`, args,
    );
    const lines = [['timestamp', 'admin', 'action', 'details', 'ip'].join(',')];
    for (const r of rows) lines.push([r.created_at, r.actor ?? 'system', r.action, r.details, r.ip].map(csvCell).join(','));
    await audit(db, { actorId: req.user.id, ip: req.ip, action: 'audit.export', details: { rows: rows.length } });
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="alli-run-audit.csv"');
    return lines.join('\n');
  });
}

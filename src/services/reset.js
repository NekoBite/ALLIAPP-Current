import { withTx } from '../db.js';
import { fromUnits, toUnits } from '../lib/money.js';
import { audit } from './audit.js';
import { STAFF_ROLES } from './staff.js';

/**
 * Clears member accounts before launch (scripts/reset-for-launch.js). Keeps every staff account and the member
 * emails given; deletes every other user and everything that is theirs: sessions, notifications, runs, run-cycle and
 * star history, ALLI entries, purchases and the commission they paid, deposits, sweeps, withdrawals, ledger and
 * balance, old-account requests, sponsor history. Kept accounts lose nothing of their own, but commission they earned
 * from a deleted member's purchase loses its commission row (their ledger and balance stay as they are, and the
 * report says how much that is). Old AURA RUN accounts a deleted member had moved become unmoved again, so they can be
 * moved on the launch site. A kept member whose sponsor is deleted is left with no sponsor. The audit log stays.
 *
 * One transaction. Without `confirm` it is a dry run: it reports what it would do and rolls back. It refuses, unless
 * `force`, while a member to be deleted still holds USDT or ALLI, has a withdrawal in flight, or has a deposit that
 * was never swept: deleting them would strand that money.
 */
export async function resetForLaunch(db, { keepEmails = [], confirm = false, force = false } = {}) {
  const keep = keepEmails.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
  const DRY = Symbol('dry run');
  let report = null;
  try {
    await withTx(db, async (conn) => {
      const [users] = await conn.query('SELECT id, email, role, alli_balance FROM users');
      const kept = users.filter((u) => STAFF_ROLES.includes(u.role) || keep.includes(String(u.email).toLowerCase()));
      const gone = users.filter((u) => !kept.includes(u));
      const ids = gone.map((u) => Number(u.id));
      const missing = keep.filter((e) => !users.some((u) => String(u.email).toLowerCase() === e));

      report = {
        dryRun: !confirm,
        kept: kept.map((u) => ({ email: u.email, role: u.role })),
        missingKeepEmails: missing,
        deleteUsers: ids.length,
        blocked: [],
        keptCommissionFromDeleted: { rows: 0, usdt: '0' },
        rows: {},
      };
      if (!ids.length) throw DRY;

      // Money a deleted member still holds, or that is on its way.
      const [held] = await conn.query(
        `SELECT u.id, u.email, COALESCE(b.available, 0) AS usdt, u.alli_balance AS alli,
                (SELECT COUNT(*) FROM withdrawals w WHERE w.user_id = u.id AND w.status IN ('pending_review','approved','sending')) AS open_withdrawals,
                (SELECT COUNT(*) FROM deposits d WHERE d.user_id = u.id AND d.swept_at IS NULL) AS unswept
           FROM users u LEFT JOIN balances b ON b.user_id = u.id WHERE u.id IN (?)`,
        [ids],
      );
      report.blocked = held
        .filter((h) => toUnits(h.usdt) !== 0n || toUnits(h.alli ?? 0) !== 0n || Number(h.open_withdrawals) > 0 || Number(h.unswept) > 0)
        .map((h) => ({ email: h.email, usdt: fromUnits(toUnits(h.usdt)), alli: fromUnits(toUnits(h.alli ?? 0)), openWithdrawals: Number(h.open_withdrawals), unsweptDeposits: Number(h.unswept) }));

      const col = async (sql, args) => (await conn.query(sql, args))[0].map((r) => Number(Object.values(r)[0]));
      const runIds = await col('SELECT id FROM runs WHERE user_id IN (?)', [ids]);
      const purchaseIds = await col('SELECT id FROM purchases WHERE user_id IN (?)', [ids]);
      const requestIds = await col('SELECT id FROM legacy_requests WHERE user_id IN (?)', [ids]);
      const starIds = await col(
        `SELECT id FROM star_entries WHERE user_id IN (?)${runIds.length ? ' OR run_id IN (?)' : ''}`,
        runIds.length ? [ids, runIds] : [ids],
      );
      const deletedEmails = gone.map((u) => String(u.email).toLowerCase());

      if (purchaseIds.length) {
        const [[c]] = await conn.query(
          'SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS usdt FROM commissions WHERE purchase_id IN (?) AND beneficiary_id NOT IN (?)',
          [purchaseIds, ids],
        );
        report.keptCommissionFromDeleted = { rows: Number(c.n), usdt: fromUnits(toUnits(c.usdt)) };
      }
      const [[stuckBatch]] = await conn.query('SELECT COUNT(*) AS n FROM run_cycle_batches WHERE actor_id IN (?)', [ids]);
      if (Number(stuckBatch.n)) {
        throw Object.assign(new Error(`${stuckBatch.n} bulk run-cycle changes were made by an account that would be deleted (a former staff member). Make it staff again first.`), { statusCode: 409 });
      }
      if (report.blocked.length && !force && confirm) {
        throw Object.assign(new Error(`${report.blocked.length} accounts to delete still hold money or have money on its way. Re-run with --force to delete them anyway.`), { statusCode: 409, report });
      }

      const run = async (key, sql, args) => {
        const [r] = await conn.query(sql, args);
        report.rows[key] = (report.rows[key] ?? 0) + Number(r.affectedRows ?? 0);
      };
      const IN = (list) => (list.length ? list : [0]); // `IN ()` is not SQL; no row has id 0

      // Old AURA RUN accounts and requests.
      await run('legacy_members unmoved', 'UPDATE legacy_members SET claimed_user_id = NULL, claimed_at = NULL, claim_request_id = NULL WHERE claimed_user_id IN (?) OR claim_request_id IN (?)', [ids, IN(requestIds)]);
      await run('legacy_request_messages', 'DELETE FROM legacy_request_messages WHERE request_id IN (?)', [IN(requestIds)]);
      await run('legacy_request_messages staff cleared', 'UPDATE legacy_request_messages SET staff_id = NULL WHERE staff_id IN (?)', [ids]);
      await run('legacy_requests', 'DELETE FROM legacy_requests WHERE user_id IN (?)', [ids]);
      await run('legacy_requests decider cleared', 'UPDATE legacy_requests SET decided_by = NULL WHERE decided_by IN (?)', [ids]);
      // Stars, ALLI and run cycles.
      await run('alli_entries', 'DELETE FROM alli_entries WHERE user_id IN (?) OR star_entry_id IN (?)', [ids, IN(starIds)]);
      await run('alli_deposits', 'DELETE FROM alli_deposits WHERE user_id IN (?)', [ids]);
      await run('star_entries', 'DELETE FROM star_entries WHERE id IN (?)', [IN(starIds)]);
      await run('star_entries actor cleared', 'UPDATE star_entries SET actor_id = NULL WHERE actor_id IN (?)', [ids]);
      await run('run_cycle_entries', 'DELETE FROM run_cycle_entries WHERE user_id IN (?) OR run_id IN (?)', [ids, IN(runIds)]);
      await run('run_cycle_entries actor cleared', 'UPDATE run_cycle_entries SET actor_id = NULL WHERE actor_id IN (?)', [ids]);
      await run('runs', 'DELETE FROM runs WHERE user_id IN (?)', [ids]);
      // Money.
      await run('commissions', 'DELETE FROM commissions WHERE beneficiary_id IN (?) OR purchase_id IN (?)', [ids, IN(purchaseIds)]);
      await run('purchases', 'DELETE FROM purchases WHERE user_id IN (?)', [ids]);
      await run('withdrawals', 'DELETE FROM withdrawals WHERE user_id IN (?)', [ids]);
      await run('deposits', 'DELETE FROM deposits WHERE user_id IN (?)', [ids]);
      await run('sweeps', 'DELETE FROM sweeps WHERE user_id IN (?)', [ids]);
      await run('ledger_entries', 'DELETE FROM ledger_entries WHERE user_id IN (?)', [ids]);
      await run('balances', 'DELETE FROM balances WHERE user_id IN (?)', [ids]);
      // Tree, sessions, mail.
      await run('sponsor_changes', 'DELETE FROM sponsor_changes WHERE user_id IN (?) OR to_sponsor_id IN (?)', [ids, ids]);
      await run('sponsor_changes cleared', 'UPDATE sponsor_changes SET from_sponsor_id = NULL WHERE from_sponsor_id IN (?)', [ids]);
      await run('sponsor_changes actor cleared', 'UPDATE sponsor_changes SET actor_id = NULL WHERE actor_id IN (?)', [ids]);
      await run('issue_replies', 'DELETE FROM issue_replies WHERE report_id IN (SELECT id FROM issue_reports WHERE user_id IN (?))', [ids]);
      await run('issue_replies staff cleared', 'UPDATE issue_replies SET staff_id = NULL WHERE staff_id IN (?)', [ids]);
      await run('issue_reports', 'DELETE FROM issue_reports WHERE user_id IN (?)', [ids]);
      await run('error_logs', 'UPDATE error_logs SET user_id = NULL WHERE user_id IN (?)', [ids]);
      await run('notifications', 'DELETE FROM notifications WHERE user_id IN (?)', [ids]);
      await run('sessions', 'DELETE FROM sessions WHERE user_id IN (?)', [ids]);
      await run('app_sign_in_codes', 'DELETE FROM app_sign_in_codes WHERE user_id IN (?)', [ids]);
      await run('email_outbox', 'DELETE FROM email_outbox WHERE user_id IN (?)', [ids]);
      await run('login_codes', 'DELETE FROM login_codes WHERE email IN (?)', [deletedEmails]);
      await run('treasury_challenges', 'DELETE FROM treasury_challenges WHERE requested_by IN (?)', [ids]);
      for (const [table, column] of [['hot_wallet_transfers', 'requested_by'], ['treasury_changes', 'requested_by'], ['config_versions', 'created_by'], ['legacy_imports', 'created_by'], ['broadcasts', 'created_by']]) {
        await run(`${table} ${column} cleared`, `UPDATE ${table} SET ${column} = NULL WHERE ${column} IN (?)`, [ids]);
      }
      await run('kept members left without a sponsor', 'UPDATE users SET sponsor_id = NULL, sponsor_source = NULL WHERE sponsor_id IN (?) AND id NOT IN (?)', [ids, ids]);
      await conn.query('UPDATE users SET sponsor_id = NULL WHERE id IN (?)', [ids]);
      await run('users', 'DELETE FROM users WHERE id IN (?)', [ids]);

      if (!confirm) throw DRY;
      await audit(conn, { action: 'users.reset_for_launch', details: { kept: report.kept.map((k) => k.email), deleted: ids.length, forced: force && report.blocked.length > 0, rows: report.rows } });
    });
  } catch (err) {
    if (err !== DRY) throw err;
  }
  return report;
}

// Problems members report from the app, and staff's answers. Unlike the error log (errorLog.js), these are written by a
// person: a wrong number or a confusing screen raises no error, so only the member can say it.
import { orderBy } from '../lib/sort.js';
import { withTx } from '../db.js';
import { ValidationError } from './settings.js';
import { redact } from './errorLog.js';
import { notify } from './notify.js';
import { audit } from './audit.js';

export const ISSUE_STATUSES = Object.freeze(['new', 'investigating', 'resolved']);
const PER_HOUR = 5;
const MAX_SCREENSHOT = 2 * 1024 * 1024;
const PLATFORMS = ['web', 'ios', 'android'];

// The file's own first bytes decide what it is; what the sender calls it is ignored.
const IMAGE_TYPES = [
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/webp', (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
];

const cut = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function readScreenshot(value) {
  if (value === undefined || value === null || value === '') return { data: null, type: null };
  const data = typeof value === 'string' ? Buffer.from(value, 'base64') : null;
  const type = data && IMAGE_TYPES.find(([, is]) => is(data))?.[0];
  if (!type) throw new ValidationError('The screenshot must be a PNG, JPEG or WebP picture');
  if (data.length > MAX_SCREENSHOT) throw new ValidationError('The screenshot is too large (2 MB at most)');
  return { data, type };
}

/** What had just failed in the member's app: at most ten short lines, redacted like the error log. */
const readRecent = (list) => (Array.isArray(list) ? list.slice(-10) : [])
  .map((e) => ({ at: cut(e?.at, 30), what: redact(cut(e?.what, 300)) }))
  .filter((e) => e.what);

export async function createIssue(db, userId, body) {
  const b = body && typeof body === 'object' ? body : {};
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (message.length < 5) throw new ValidationError('Tell us what went wrong (at least 5 characters)');
  if (message.length > 2000) throw new ValidationError('Keep it under 2,000 characters');
  const shot = readScreenshot(b.screenshot);
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM issue_reports WHERE user_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR', [userId]);
  if (Number(n) >= PER_HOUR) throw Object.assign(new Error('You have sent several reports just now. Please try again in an hour.'), { statusCode: 429 });
  const [r] = await db.query(
    `INSERT INTO issue_reports (user_id, message, screen, platform, app_version, device, recent_errors, screenshot, screenshot_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [userId, message, cut(b.screen, 200).split(/[?#]/)[0] || '/', PLATFORMS.includes(b.platform) ? b.platform : 'unknown',
      cut(b.version, 30), cut(b.device, 300), JSON.stringify(readRecent(b.recentErrors)), shot.data, shot.type],
  );
  return { id: Number(r.insertId) };
}

const notFound = () => Object.assign(new Error('Report not found'), { statusCode: 404 });

const ISSUE_SORTS = { reported: 'i.created_at', member: "COALESCE(NULLIF(u.username, ''), u.email)", screen: 'i.screen', status: 'i.status' };

export async function listIssues(db, { status, q, sort = '', page = 1, pageSize = 50 }) {
  const where = ['1 = 1'];
  const args = [];
  if (ISSUE_STATUSES.includes(status)) { where.push('i.status = ?'); args.push(status); }
  else if (status !== 'all') where.push("i.status <> 'resolved'");
  if (q) {
    const like = `%${String(q).replace(/[%_\\]/g, '\\$&')}%`;
    where.push('(i.message LIKE ? OR i.screen LIKE ? OR u.email LIKE ? OR u.username LIKE ?)');
    args.push(like, like, like, like);
  }
  const from = `FROM issue_reports i JOIN users u ON u.id = i.user_id WHERE ${where.join(' AND ')}`;
  const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total ${from}`, args);
  const [rows] = await db.query(
    `SELECT i.id, i.message, i.screen, i.platform, i.status, i.created_at, i.screenshot IS NOT NULL AS has_screenshot, u.email, u.username
       ${from} ORDER BY ${orderBy(sort, ISSUE_SORTS, { id: 'i.id', fallback: 'i.id DESC' })} LIMIT ? OFFSET ?`,
    [...args, pageSize, (page - 1) * pageSize],
  );
  const [[{ fresh }]] = await db.query("SELECT COUNT(*) AS fresh FROM issue_reports WHERE status = 'new'");
  return { rows, total, fresh: Number(fresh), page, pageSize };
}

/** One report with its answers. `withErrors` adds the error log's entries for this member around the time. */
export async function getIssue(db, id, { withErrors = false } = {}) {
  const [[report]] = await db.query(
    `SELECT i.id, i.user_id, i.message, i.screen, i.platform, i.app_version, i.device, i.recent_errors, i.status, i.created_at,
            i.screenshot IS NOT NULL AS has_screenshot, u.email, u.username
       FROM issue_reports i JOIN users u ON u.id = i.user_id WHERE i.id = ?`, [id],
  );
  if (!report) throw notFound();
  if (typeof report.recent_errors === 'string') report.recent_errors = JSON.parse(report.recent_errors);
  const [replies] = await db.query(
    `SELECT r.id, r.body, r.created_at, u.email AS staff FROM issue_replies r LEFT JOIN users u ON u.id = r.staff_id
      WHERE r.report_id = ? ORDER BY r.id`, [id],
  );
  let errors = null;
  if (withErrors) {
    [errors] = await db.query(
      `SELECT id, source, level, context, message, last_seen_at FROM error_logs
        WHERE user_id = ? AND last_seen_at BETWEEN ? - INTERVAL 24 HOUR AND ? + INTERVAL 1 HOUR
        ORDER BY last_seen_at DESC LIMIT 20`, [report.user_id, report.created_at, report.created_at],
    );
  }
  return { report, replies, errors };
}

export async function issueScreenshot(db, id) {
  const [[row]] = await db.query('SELECT screenshot, screenshot_type FROM issue_reports WHERE id = ?', [id]);
  if (!row?.screenshot) throw notFound();
  return { data: row.screenshot, type: row.screenshot_type };
}

export async function setIssueStatus(db, actor, { id, status, ip }) {
  if (!ISSUE_STATUSES.includes(status)) throw new ValidationError('Unknown status');
  const [r] = await db.query('UPDATE issue_reports SET status = ? WHERE id = ?', [status, id]);
  if (!r.affectedRows) throw notFound();
  await audit(db, { actorId: actor.id, ip, action: 'issues.status', details: { reportId: id, status } });
  return { ok: true };
}

/** An answer to the member: kept on the report, and sent as a notification and an email. */
export async function replyIssue(db, actor, { id, body, ip }) {
  const text = typeof body === 'string' ? body.trim() : '';
  if (!text) throw new ValidationError('Write a reply first');
  if (text.length > 2000) throw new ValidationError('Keep the reply under 2,000 characters');
  await withTx(db, async (conn) => {
    const [[report]] = await conn.query('SELECT user_id, status FROM issue_reports WHERE id = ? FOR UPDATE', [id]);
    if (!report) throw notFound();
    await conn.query('INSERT INTO issue_replies (report_id, staff_id, body) VALUES (?, ?, ?)', [id, actor.id, text]);
    if (report.status === 'new') await conn.query("UPDATE issue_reports SET status = 'investigating' WHERE id = ?", [id]);
    await notify(conn, report.user_id, { kind: 'support', title: 'A reply to the problem you reported', body: text });
  });
  await audit(db, { actorId: actor.id, ip, action: 'issues.reply', details: { reportId: id } });
  return { ok: true };
}

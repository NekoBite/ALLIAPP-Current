import { withTx } from '../db.js';
import { noticeEmail } from '../lib/emails.js';
import { normaliseEmail } from './users.js';
import { ValidationError } from './settings.js';
import { audit } from './audit.js';
import { recordError } from './errorLog.js';

/**
 * Notifications (see migrations/017_notifications.sql). `notify` is the one way to tell a member something: a row for
 * the bell in the app, and an email in the outbox. Call it with the transaction's connection, so a notice about a
 * purchase that rolls back is never sent.
 *
 * `optional` kinds are emails the member can turn off (Account → Notifications); the others are about their own money
 * or account and always go.
 */
export const KINDS = Object.freeze({
  team_signup: { optional: true },
  commission: { optional: true },
  missed_commission: { optional: true },
  membership: { optional: false },
  membership_expiring: { optional: true },
  deposit: { optional: false },
  withdrawal: { optional: false },
  // A member-to-member transfer: the recipient is always told (it is their money); the sender can turn the copy off.
  transfer_in: { optional: true },
  transfer_out: { optional: true },
  legacy: { optional: false },
  announcement: { optional: true },
  // A Garden planting, sell-back or staff planting: it is about the member's own money, so it always goes.
  garden: { optional: false },
  // Staff's answer to a problem the member reported: they asked, so it always goes.
  support: { optional: false },
});

const clip = (s, n) => String(s ?? '').trim().slice(0, n);

export async function notify(conn, userId, { kind, title, body, link = null, email = true, cta = undefined }) {
  if (!KINDS[kind]) throw new Error(`Unknown notification kind ${kind}`);
  const t = clip(title, 160);
  const b = clip(body, 2000);
  const [res] = await conn.query(
    'INSERT INTO notifications (user_id, kind, title, body, link) VALUES (?, ?, ?, ?, ?)',
    [userId, kind, t, b, link],
  );
  if (email) await queueEmail(conn, userId, { kind, title: t, body: b, link, cta });
  return Number(res.insertId);
}

async function queueEmail(conn, userId, { kind, title, body, link, cta, force = false }) {
  const [[u]] = await conn.query('SELECT email, email_notifications, suspended_at FROM users WHERE id = ?', [userId]);
  const optional = KINDS[kind]?.optional ?? true;
  if (!u?.email || u.suspended_at) return false;
  if (optional && !force && !u.email_notifications) return false;
  await conn.query(
    'INSERT INTO email_outbox (user_id, to_email, subject, payload) VALUES (?, ?, ?, ?)',
    [userId, u.email, clip(title.startsWith('ALLI APP') ? title : `ALLI APP: ${title}`, 200), JSON.stringify({ title, body, link, cta, optional })],
  );
  return true;
}

/** "s***@gmail.com": enough for a sponsor to recognise someone they invited, without handing out addresses. */
export function maskEmail(email) {
  const [name = '', domain = ''] = String(email).split('@');
  return `${name.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(5, name.length - 1)))}@${domain}`;
}

// ------------------------------------------------------------------ the member's view

export async function listNotifications(db, userId, { before = null, limit = 30 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const [rows] = await db.query(
    `SELECT id, kind, title, body, link, read_at, created_at FROM notifications
      WHERE user_id = ? ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
    before ? [userId, Number(before), n + 1] : [userId, n + 1],
  );
  const more = rows.length > n;
  const items = rows.slice(0, n).map((r) => ({
    id: Number(r.id), kind: r.kind, title: r.title, body: r.body, link: r.link, read: !!r.read_at, createdAt: r.created_at,
  }));
  const [[u]] = await db.query('SELECT email_notifications FROM users WHERE id = ?', [userId]);
  return { items, unread: await unreadCount(db, userId), nextBefore: more ? items.at(-1).id : null, emailNotifications: u?.email_notifications !== 0 };
}

export async function unreadCount(db, userId) {
  const [[r]] = await db.query('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [userId]);
  return Number(r.n);
}

/** Marks the given notifications read, or all of them when `ids` is empty. Only the member's own. */
export async function markRead(db, userId, ids = []) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((x) => Number.isInteger(x) && x > 0).slice(0, 500);
  if (list.length) {
    await db.query('UPDATE notifications SET read_at = UTC_TIMESTAMP() WHERE user_id = ? AND read_at IS NULL AND id IN (?)', [userId, list]);
  } else {
    await db.query('UPDATE notifications SET read_at = UTC_TIMESTAMP() WHERE user_id = ? AND read_at IS NULL', [userId]);
  }
  return { unread: await unreadCount(db, userId) };
}

export async function setEmailNotifications(db, userId, on) {
  await db.query('UPDATE users SET email_notifications = ? WHERE id = ?', [on ? 1 : 0, userId]);
  return { emailNotifications: !!on };
}

// ------------------------------------------------------------------ announcements from the back office

const AUDIENCES = {
  all: ['all members', ''],
  active: ['members with an active membership', 'AND u.membership_expires_at > UTC_TIMESTAMP()'],
  inactive: ['members without an active membership', 'AND (u.membership_expires_at IS NULL OR u.membership_expires_at <= UTC_TIMESTAMP())'],
  member: ['one member', 'AND u.id = ?'],
};

async function resolveAudience(db, { audience, member }) {
  if (!AUDIENCES[audience]) throw new ValidationError('Choose who it is for');
  let targetId = null;
  if (audience === 'member') {
    const q = String(member ?? '').trim().replace(/^@/, '');
    if (!q) throw new ValidationError('Enter the member\'s username or email');
    const email = normaliseEmail(q);
    const [[u]] = await db.query(
      `SELECT id FROM users WHERE ${email ? 'email = ?' : 'LOWER(username) = LOWER(?)'} LIMIT 1`,
      [email || q],
    );
    if (!u) throw new ValidationError(`No member ${q}`);
    targetId = Number(u.id);
  }
  // Members only: staff accounts and suspended members are left out.
  const where = `u.role = 'user' AND u.suspended_at IS NULL ${AUDIENCES[audience][1]}`;
  return { where, args: targetId ? [targetId] : [], targetId, label: AUDIENCES[audience][0] };
}

/** How many members an announcement would reach, and how many of them by email. */
export async function previewBroadcast(db, { audience, member, email }) {
  const a = await resolveAudience(db, { audience, member });
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS n, SUM(u.email_notifications = 1 ${audience === 'member' ? 'OR 1' : ''}) AS e FROM users u WHERE ${a.where}`,
    a.args,
  );
  return { recipients: Number(r.n), emails: email ? Number(r.e || 0) : 0, label: a.label };
}

/**
 * Sends an announcement: a notification for every member in the audience, and (when `email` is on) an email to each
 * who has not turned announcement emails off. A message to one member is always emailed when `email` is on.
 */
export async function sendBroadcast(ctx, admin, { audience, member, title, body, link, email = false, ip = null }) {
  const t = clip(title, 160);
  const b = clip(body, 2000);
  if (!t) throw new ValidationError('Give it a title');
  if (!b) throw new ValidationError('Write the message');
  const l = clip(link, 255) || null;
  if (l && !/^\/[A-Za-z0-9/_\-?=&.]*$/.test(l) && !/^https:\/\/[^\s]+$/.test(l)) {
    throw new ValidationError('The link must be a screen of the app (starting with /) or an https:// address');
  }
  const a = await resolveAudience(ctx.db, { audience, member });
  return withTx(ctx.db, async (conn) => {
    const [res] = await conn.query(
      'INSERT INTO broadcasts (title, body, link, audience, target_user_id, send_email, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [t, b, l, audience, a.targetId, email ? 1 : 0, admin.id],
    );
    const id = Number(res.insertId);
    const [n] = await conn.query(
      `INSERT INTO notifications (user_id, kind, title, body, link, broadcast_id)
       SELECT u.id, 'announcement', ?, ?, ?, ? FROM users u WHERE ${a.where}`,
      [t, b, l, id, ...a.args],
    );
    let emails = 0;
    if (email) {
      const payload = JSON.stringify({ title: t, body: b, link: l, optional: audience !== 'member' });
      const [m] = await conn.query(
        `INSERT INTO email_outbox (user_id, to_email, subject, payload)
         SELECT u.id, u.email, ?, ? FROM users u WHERE ${a.where} ${audience === 'member' ? '' : 'AND u.email_notifications = 1'}`,
        [clip(`ALLI APP: ${t}`, 200), payload, ...a.args],
      );
      emails = m.affectedRows;
    }
    await conn.query('UPDATE broadcasts SET recipients = ?, emails = ? WHERE id = ?', [n.affectedRows, emails, id]);
    await audit(conn, { actorId: admin.id, ip, action: 'notifications.broadcast', details: { id, audience, targetId: a.targetId, title: t, recipients: n.affectedRows, emails } });
    return { id, recipients: n.affectedRows, emails };
  });
}

export async function listBroadcasts(db) {
  const [rows] = await db.query(
    `SELECT b.id, b.title, b.body, b.link, b.audience, b.send_email, b.recipients, b.emails, b.created_at,
            u.email AS created_by, t.username AS target_username, t.email AS target_email,
            (SELECT COUNT(*) FROM notifications n WHERE n.broadcast_id = b.id AND n.read_at IS NOT NULL) AS read_count
       FROM broadcasts b LEFT JOIN users u ON u.id = b.created_by LEFT JOIN users t ON t.id = b.target_user_id
      ORDER BY b.id DESC LIMIT 50`,
  );
  const [[q]] = await db.query("SELECT COUNT(*) AS pending FROM email_outbox WHERE status IN ('pending','sending')");
  return { broadcasts: rows, emailsWaiting: Number(q.pending) };
}

// ------------------------------------------------------------------ background jobs (run by the web server)

/** Sends up to `batch` waiting emails. Each is claimed first, so a restart never sends one twice at the same moment. */
export async function sendOutbox(ctx, { batch = 20, maxAttempts = 3 } = {}) {
  const { db, cfg, mailer } = ctx;
  // Anything left half-sent by a crash goes back in the queue after ten minutes.
  await db.query("UPDATE email_outbox SET status = 'pending' WHERE status = 'sending' AND updated_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE");
  const [rows] = await db.query("SELECT * FROM email_outbox WHERE status = 'pending' ORDER BY id LIMIT ?", [batch]);
  let sent = 0;
  for (const r of rows) {
    const [claim] = await db.query("UPDATE email_outbox SET status = 'sending', attempts = attempts + 1 WHERE id = ? AND status = 'pending'", [r.id]);
    if (claim.affectedRows !== 1) continue;
    try {
      const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
      const m = noticeEmail({ publicUrl: cfg.publicUrl, title: p.title, body: p.body, link: p.link, cta: p.cta || undefined, optional: !!p.optional });
      await mailer.send({ to: r.to_email, subject: r.subject, text: m.text, html: m.html });
      await db.query("UPDATE email_outbox SET status = 'sent', sent_at = UTC_TIMESTAMP(), error = NULL WHERE id = ?", [r.id]);
      sent += 1;
    } catch (err) {
      const failed = Number(r.attempts) + 1 >= maxAttempts;
      if (failed) await recordError(db, { level: 'warn', context: 'sending email', err, message: `Gave up after ${maxAttempts} attempts` });
      await db.query('UPDATE email_outbox SET status = ?, error = ? WHERE id = ?', [failed ? 'failed' : 'pending', String(err?.message || err).slice(0, 500), r.id]);
    }
  }
  return sent;
}

/** Members whose membership ends within `days`, reminded once per membership period. */
export async function remindExpiring(db, { days = 3 } = {}) {
  const [rows] = await db.query(
    `SELECT id, membership_expires_at FROM users
      WHERE role = 'user' AND suspended_at IS NULL
        AND membership_expires_at > UTC_TIMESTAMP() AND membership_expires_at <= UTC_TIMESTAMP() + INTERVAL ? DAY
        AND (expiry_reminded_at IS NULL OR expiry_reminded_at < membership_expires_at - INTERVAL ? DAY)
      LIMIT 200`,
    [days, days + 1],
  );
  for (const u of rows) {
    await withTx(db, async (conn) => {
      const [res] = await conn.query(
        `UPDATE users SET expiry_reminded_at = UTC_TIMESTAMP()
          WHERE id = ? AND (expiry_reminded_at IS NULL OR expiry_reminded_at < membership_expires_at - INTERVAL ? DAY)`,
        [u.id, days + 1],
      );
      if (res.affectedRows !== 1) return;
      const when = new Date(u.membership_expires_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      await notify(conn, u.id, {
        kind: 'membership_expiring',
        title: 'Your membership ends soon',
        body: `Your ALLI APP membership ends on ${when}. Renew it to keep your run cycles and keep earning commission from your team.`,
        link: '/account/balance', cta: 'Renew membership',
      });
    });
  }
  return rows.length;
}

/** The web server's background loop: emails every few seconds, membership reminders every ten minutes. */
export function startNotificationJobs(ctx, { everyMs = Number(process.env.EMAIL_POLL_MS || 5000) } = {}) {
  let stopped = false;
  let nextReminders = 0;
  const batch = Number(process.env.EMAIL_BATCH || 20);
  const tick = async () => {
    if (stopped) return;
    try {
      await sendOutbox(ctx, { batch });
      if (Date.now() >= nextReminders) {
        await remindExpiring(ctx.db);
        nextReminders = Date.now() + 10 * 60_000;
      }
    } catch (err) {
      ctx.log?.error?.({ err: err.message }, 'notification jobs failed; will retry');
      await recordError(ctx.db, { context: 'notification jobs', err });
    }
    if (!stopped) timer = setTimeout(tick, everyMs);
  };
  let timer = setTimeout(tick, 2000);
  return () => { stopped = true; clearTimeout(timer); };
}

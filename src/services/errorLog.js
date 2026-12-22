// The error log the back office shows (System, Error Logs). Every process records here what it also prints to its own
// log, so staff see failures without SSH. Recording never throws: a broken database must not turn one error into two.
import { createHash } from 'node:crypto';

export const ERROR_SOURCES = Object.freeze(['web', 'deposits', 'payouts']);
const KEEP_DAYS = 90;
const KEEP_ROWS = 2000;
const PRUNE_EVERY_MS = 60 * 60_000;

// Values that must never reach a page: RPC and SMTP addresses carry API keys and passwords.
const SECRET_VARS = [
  'PAYOUT_PRIVATE_KEY', 'TREASURY_PRIVATE_KEY', 'DEPOSIT_MNEMONIC', 'APP_SECRET', 'DB_PASSWORD', 'SMTP_URL',
  'GOOGLE_CLIENT_SECRET', 'BSC_RPC_URL', 'BSC_WS_URL',
];

/** Text safe to show staff: no configured secrets, no paths or logins in URLs, no full email addresses. */
export function redact(text) {
  let s = String(text ?? '');
  for (const name of SECRET_VARS) {
    const v = process.env[name];
    // Very short values are not secrets worth hiding, and replacing them would garble every message.
    if (v && v.length >= 8) s = s.split(v).join(`[${name}]`);
  }
  return s
    .replace(/\b(https?|wss?|smtps?|mysql):\/\/(?:[^\s/"'<>@]*@)?([^\s/"'<>?#),]+)[^\s"'<>),]*/gi, '$1://$2/…')
    .replace(/\b(authorization|password|passwd|secret|api[_-]?key|access[_-]?token)(["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',;}]{4,}/gi, '$1$2[hidden]')
    .replace(/\bBearer\s+[\w.~+/=-]{8,}/g, 'Bearer [hidden]')
    .replace(/\b([\w.+-]{1,2})[\w.+-]*@([\w-]+\.[\w.-]+)/g, '$1***@$2');
}

// Ids, amounts, hashes and quoted values differ between occurrences of one problem.
const shape = (message) => message
  .replace(/0x[0-9a-f]+/gi, '#')
  .replace(/'[^']*'|"[^"]*"/g, '#')
  .replace(/\d+/g, '#');

let prunedAt = 0;
export async function pruneErrors(db) {
  await db.query('DELETE FROM error_logs WHERE last_seen_at < UTC_TIMESTAMP() - INTERVAL ? DAY', [KEEP_DAYS]);
  await db.query(
    `DELETE FROM error_logs WHERE id IN
       (SELECT id FROM (SELECT id FROM error_logs ORDER BY last_seen_at DESC, id DESC LIMIT 100000 OFFSET ?) old)`,
    [KEEP_ROWS],
  );
}

/**
 * Records one failure. `context` says where it happened; `err` (an Error or a string) says what. `message` overrides the
 * error's own text. Returns nothing and never throws.
 */
export async function recordError(db, { source = 'web', level = 'error', context, err = null, message = null, userId = null }) {
  try {
    const own = err?.shortMessage || err?.message || (typeof err === 'string' ? err : '');
    const text = redact([message, own].filter(Boolean).join(': ') || 'Unknown error').slice(0, 500);
    const where = redact(context).slice(0, 160);
    const detail = err?.stack ? redact(err.stack).slice(0, 8000) : null;
    const fingerprint = createHash('sha256').update([source, level, where, err?.code ?? '', shape(text)].join('\n')).digest('hex');
    await db.query(
      `INSERT INTO error_logs (fingerprint, source, level, context, message, detail, user_id, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())
       ON DUPLICATE KEY UPDATE occurrences = occurrences + 1, last_seen_at = UTC_TIMESTAMP(), message = VALUES(message),
         detail = VALUES(detail), user_id = VALUES(user_id), resolved_at = NULL, resolved_by = NULL`,
      [fingerprint, source, level, where, text, detail, userId],
    );
    if (Date.now() - prunedAt > PRUNE_EVERY_MS) {
      prunedAt = Date.now();
      await pruneErrors(db);
    }
  } catch (e) {
    console.error('could not save to the error log', e.message);
  }
}

// What a treasury worker step can report that staff should know about. The rest is normal progress.
const BAD_ACTIONS = {
  failed: 'error', stuck: 'error', broadcast_error: 'error', dropped: 'warn', seed_mismatch: 'error',
  insufficient: 'warn', insufficient_gas: 'warn',
};

/** Records the outcome of a treasury worker step ({ action, id, error, message }) when it is a failure. */
export async function recordResult(db, what, r) {
  const level = BAD_ACTIONS[r.action];
  if (!level) return;
  const reason = r.error || r.message || '';
  await recordError(db, {
    source: 'payouts', level, context: what,
    message: `${what}${r.id ? ` #${r.id}` : ''}: ${r.action.replace(/_/g, ' ')}${reason ? `: ${reason}` : ''}`,
  });
}

/** A `log` object for code that takes one: prints as before, and records warnings and errors. */
export function recordingLog(db, source, context, base) {
  const record = (level) => (o, m) => {
    base[level]?.(o, m);
    const fields = typeof o === 'object' && o !== null ? o : {};
    const err = fields.err ?? fields.reason ?? null;
    void recordError(db, { source, level, context, err, message: m ?? (typeof o === 'string' ? o : null) });
  };
  return { info: (o, m) => base.info?.(o, m), warn: record('warn'), error: record('error') };
}

/** A crash is recorded before the process exits (PM2 then restarts it, as before). */
export function recordCrashes(db, source) {
  const crash = (kind) => (err) => {
    console.error(kind, err);
    // Never hang a crashing process on a database that does not answer.
    setTimeout(() => process.exit(1), 3000).unref();
    void recordError(db, { source, context: 'process crash', err, message: kind }).finally(() => process.exit(1));
  };
  process.on('uncaughtException', crash('Uncaught exception'));
  process.on('unhandledRejection', crash('Unhandled rejection'));
}

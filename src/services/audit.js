export async function audit(db, { actorId = null, action, details = null, ip = null }) {
  await db.query(
    'INSERT INTO audit_log (actor_id, action, details, ip) VALUES (?, ?, ?, ?)',
    [actorId, action, details === null ? null : JSON.stringify(details), ip],
  );
}

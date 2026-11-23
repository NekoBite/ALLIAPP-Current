/**
 * Downline of a user, generation by generation, up to maxDepth.
 * Returns [{ id, username, generation, joinedAt, active }].
 */
export async function downline(db, userId, maxDepth = 4) {
  const [rows] = await db.query(
    `WITH RECURSIVE tree AS (
       SELECT id, username, sponsor_id, created_at, membership_expires_at, 1 AS generation
         FROM users WHERE sponsor_id = ?
       UNION ALL
       SELECT u.id, u.username, u.sponsor_id, u.created_at, u.membership_expires_at, t.generation + 1
         FROM users u JOIN tree t ON u.sponsor_id = t.id
        WHERE t.generation < ?
     )
     SELECT id, username, sponsor_id, generation, created_at, membership_expires_at FROM tree
     ORDER BY generation, created_at`,
    [userId, maxDepth],
  );
  const now = new Date();
  return rows.map((r) => ({
    id: r.id,
    sponsorId: r.sponsor_id,
    username: r.username,
    generation: r.generation,
    joinedAt: r.created_at,
    active: !!r.membership_expires_at && new Date(r.membership_expires_at) > now,
  }));
}

/** The chain above a user: [{ generation, id, username, email }], nearest first. For staff only (it has emails). */
export async function upline(db, userId, maxDepth = 4) {
  const out = [];
  let [[u]] = await db.query('SELECT sponsor_id FROM users WHERE id = ?', [userId]);
  for (let g = 1; g <= maxDepth && u?.sponsor_id; g++) {
    const [[s]] = await db.query('SELECT id, username, email, sponsor_id FROM users WHERE id = ?', [u.sponsor_id]);
    if (!s) break;
    out.push({ generation: g, id: s.id, username: s.username, email: s.email });
    u = s;
  }
  return out;
}

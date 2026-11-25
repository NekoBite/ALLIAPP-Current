import mysql from 'mysql2/promise';

export function createPool(dbConfig) {
  const pool = mysql.createPool({
    ...dbConfig,
    connectionLimit: 10,
    // DECIMAL columns come back as strings, so money never passes through floats.
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
    timezone: 'Z',
    dateStrings: false,
    multipleStatements: false,
  });
  // Every timestamp in the database is UTC, whatever the server's local timezone is.
  pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));
  return pool;
}

/**
 * Run fn(conn) inside a transaction; commits on success, rolls back on throw.
 * `isolation` (e.g. 'READ COMMITTED') applies to this transaction only. Money paths that update a balance another
 * transaction may have touched need it: MariaDB's default REPEATABLE READ answers such an UPDATE with ER_CHECKREAD
 * ("Record has changed since last read") instead of using the committed row.
 */
export async function withTx(pool, fn, { isolation } = {}) {
  const conn = await pool.getConnection();
  try {
    if (isolation) await conn.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* connection may be gone */ }
    throw err;
  } finally {
    conn.release();
  }
}

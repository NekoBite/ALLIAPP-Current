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

/** Run fn(conn) inside a transaction; commits on success, rolls back on throw. */
export async function withTx(pool, fn) {
  const conn = await pool.getConnection();
  try {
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

'use strict';

const { Pool, types } = require('pg');

// Postgres DATE (OID 1082) is a calendar day with no time zone. By default node-pg turns it
// into a JS Date at local midnight, which JSON-serialises in UTC: on a server east of UTC
// "2026-12-08" came back as "2026-12-07T21:00:00.000Z" (shown a day early, and re-saved a
// day early by the edit form). Keep it as the plain 'YYYY-MM-DD' string instead.
const DATE_OID = 1082;
types.setTypeParser(DATE_OID, (value) => value);

/**
 * Creates a pg Pool from DATABASE_URL. The pool opens connections through the
 * URL's DNS name each time, so a restarted Postgres pod (new IP) is picked up
 * automatically; broken idle clients are dropped via the 'error' handler.
 */
function createPool(config, log = console) {
  if (!config.databaseUrl) return null;
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
  pool.on('error', (err) => {
    log.error(`[db] idle client error: ${err.message}`);
  });
  return pool;
}

/** Runs fn(client) inside a transaction. */
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* connection already broken */
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createPool, withTransaction };

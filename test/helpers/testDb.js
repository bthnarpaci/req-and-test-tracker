'use strict';

/**
 * Safety guard for integration tests, which wipe the public schema of their database.
 *
 * Before ANY connection is opened (so before any SQL), the target must be:
 *   - host exactly `localhost` or `127.0.0.1`
 *   - a database name containing "test" (case-insensitive)
 *
 * The URL is resolved with pg's own connection-string parser — the same code the driver
 * uses — because query parameters override the URL parts: for
 * `postgres://u@localhost/tracker_test?host=db.example` pg really connects to db.example.
 */
const { Pool } = require('pg');

// pg-connection-string is pg's dependency; resolve it through pg so we use exactly its copy.
const { parse } = require(require.resolve('pg-connection-string', { paths: [require.resolve('pg')] }));

const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1']);

class UnsafeTestDatabaseError extends Error {
  constructor(reason) {
    super(
      `Refusing to run integration tests: ${reason}. TEST_DATABASE_URL must point to a local ` +
      'throwaway database (host localhost or 127.0.0.1, database name containing "test"), ' +
      'because these tests DROP the public schema.',
    );
    this.name = 'UnsafeTestDatabaseError';
  }
}

/** Validates the URL without connecting. Returns { host, port, database } or throws. */
function assertLocalTestDatabase(url) {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new UnsafeTestDatabaseError('TEST_DATABASE_URL is empty');
  }
  let cfg;
  try {
    cfg = parse(url);
  } catch {
    throw new UnsafeTestDatabaseError('TEST_DATABASE_URL is not a valid connection string');
  }
  const host = String(cfg.host || '').toLowerCase();
  const database = String(cfg.database || '');
  if (!host) {
    throw new UnsafeTestDatabaseError('no host given (pg would fall back to PGHOST / a socket)');
  }
  if (!ALLOWED_HOSTS.has(host)) {
    throw new UnsafeTestDatabaseError(`host "${host}" is not localhost or 127.0.0.1`);
  }
  if (!database) {
    throw new UnsafeTestDatabaseError('no database name given (pg would fall back to PGDATABASE / the user name)');
  }
  if (!database.toLowerCase().includes('test')) {
    throw new UnsafeTestDatabaseError(`database "${database}" does not contain "test"`);
  }
  return { host, port: cfg.port || '5432', database };
}

/** Guard first, then open the pool. PoolClass is injectable so tests can prove no connection is made. */
function openTestPool(url, { max = 5, PoolClass = Pool } = {}) {
  assertLocalTestDatabase(url);
  return new PoolClass({ connectionString: url, max });
}

/** Wipes and recreates the public schema. Re-checks the guard so it can never run unguarded. */
async function resetSchema(pool, url) {
  assertLocalTestDatabase(url);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}

module.exports = { assertLocalTestDatabase, openTestPool, resetSchema, UnsafeTestDatabaseError, ALLOWED_HOSTS };

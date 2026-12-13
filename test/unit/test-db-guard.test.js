'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  assertLocalTestDatabase,
  openTestPool,
  resetSchema,
  UnsafeTestDatabaseError,
} = require('../helpers/testDb');

/** Fake pg.Pool: records construction and every query, never touches the network. */
function makeFakePool() {
  const calls = { constructed: 0, queries: [] };
  class FakePool {
    constructor() { calls.constructed += 1; }
    async query(sql) { calls.queries.push(sql); return { rows: [] }; }
  }
  return { FakePool, calls };
}

const SAFE = [
  'postgres://tracker:pw@localhost:5432/tracker_test',
  'postgres://tracker:pw@127.0.0.1:55432/tracker_test',
  'postgresql://tracker@LOCALHOST/test',
  'postgres://tracker@localhost/TEST_db',
  'postgres://tracker@127.0.0.1/mytestdb?sslmode=disable',
];

const UNSAFE = {
  'remote host': 'postgres://u:p@db.example.com:5432/tracker_test',
  'cluster DNS name (VibeHub-style)': 'postgres://u:p@postgres.project-ns.svc.cluster.local:5432/tracker_test',
  'other private IP': 'postgres://u:p@10.0.0.5:5432/tracker_test',
  'look-alike host': 'postgres://u:p@localhost.evil.example/tracker_test',
  'IP look-alike host': 'postgres://u:p@127.0.0.1.nip.io/tracker_test',
  'host overridden by ?host= query param': 'postgres://u:p@localhost:5432/tracker_test?host=db.example.com',
  'no host (falls back to PGHOST)': 'postgres:///tracker_test',
  'unix socket host': 'postgres://u@%2Fvar%2Frun%2Fpostgresql/tracker_test',
  'database without "test"': 'postgres://u:p@localhost:5432/tracker',
  '"test" only in the user name': 'postgres://test_user:p@localhost:5432/tracker',
  '"test" only in the password': 'postgres://u:test@localhost:5432/tracker',
  'no database name': 'postgres://u:p@localhost:5432',
  'empty string': '',
  'undefined': undefined,
};

test.describe('integration test database guard', () => {
  for (const url of SAFE) {
    test.it(`accepts local test database: ${url}`, () => {
      assert.doesNotThrow(() => assertLocalTestDatabase(url));
    });
  }

  for (const [why, url] of Object.entries(UNSAFE)) {
    test.it(`rejects ${why}`, () => {
      assert.throws(() => assertLocalTestDatabase(url), UnsafeTestDatabaseError);
    });
  }

  test.it('returns the effective host and database', () => {
    assert.deepEqual(
      assertLocalTestDatabase('postgres://u:p@127.0.0.1:55432/tracker_test'),
      { host: '127.0.0.1', port: '55432', database: 'tracker_test' },
    );
  });

  test.it('explains the reason without leaking the password', () => {
    try {
      assertLocalTestDatabase('postgres://u:s3cretPw@db.example.com/prod');
      assert.fail('should have thrown');
    } catch (err) {
      assert.match(err.message, /db\.example\.com/);
      assert.doesNotMatch(err.message, /s3cretPw/);
    }
  });

  test.it('openTestPool never constructs a pool (so runs no SQL) for an unsafe URL', () => {
    for (const url of Object.values(UNSAFE)) {
      const { FakePool, calls } = makeFakePool();
      assert.throws(() => openTestPool(url, { PoolClass: FakePool }), UnsafeTestDatabaseError);
      assert.equal(calls.constructed, 0, String(url));
      assert.equal(calls.queries.length, 0, String(url));
    }
  });

  test.it('openTestPool constructs a pool for a safe URL', () => {
    const { FakePool, calls } = makeFakePool();
    openTestPool(SAFE[0], { PoolClass: FakePool });
    assert.equal(calls.constructed, 1);
  });

  test.it('resetSchema refuses to run DROP SCHEMA against an unsafe URL', async () => {
    const { FakePool, calls } = makeFakePool();
    const pool = new FakePool();
    await assert.rejects(resetSchema(pool, 'postgres://u:p@db.example.com/tracker_test'), UnsafeTestDatabaseError);
    assert.equal(calls.queries.length, 0);

    await resetSchema(pool, SAFE[0]);
    assert.deepEqual(calls.queries, ['DROP SCHEMA public CASCADE; CREATE SCHEMA public;']);
  });
});

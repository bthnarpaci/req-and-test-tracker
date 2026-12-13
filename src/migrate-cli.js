'use strict';

// Runs schema migrations once and exits: `npm run migrate` (needs DATABASE_URL).
const { loadConfig } = require('./config');
const { createPool } = require('./db');
const { migrate } = require('./migrations');

(async () => {
  const pool = createPool(loadConfig());
  if (!pool) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  try {
    await migrate(pool);
    console.log('Migrations up to date');
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

'use strict';

/** All runtime configuration comes from environment variables (no secrets in code). */
function loadConfig(env = process.env) {
  const port = Number(env.PORT || 8080);
  const poolMax = Number(env.DB_POOL_MAX || 5);
  return {
    port: Number.isInteger(port) && port > 0 ? port : 8080,
    databaseUrl: env.DATABASE_URL || null,
    dbPoolMax: Number.isInteger(poolMax) && poolMax > 0 ? poolMax : 5,
    logLevel: env.LOG_LEVEL || 'info',
    shutdownTimeoutMs: Number(env.SHUTDOWN_TIMEOUT_MS || 10000),
  };
}

module.exports = { loadConfig };

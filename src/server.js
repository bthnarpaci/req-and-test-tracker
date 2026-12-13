'use strict';

const { loadConfig } = require('./config');
const { createPool } = require('./db');
const { migrate } = require('./migrations');
const { createApp } = require('./app');
const { loadAiConfig, createAiClient } = require('./ai/client');

const config = loadConfig();
const log = console;
const aiConfig = loadAiConfig();
const state = {
  pool: createPool(config, log),
  ai: createAiClient(aiConfig, { log }),
  migrated: false,
  draining: false,
};
// Never log the key — only whether AI is on and which model was picked.
log.info(aiConfig.enabled
  ? `[startup] AI assistant enabled (model ${aiConfig.model})`
  : `[startup] AI assistant disabled: ${aiConfig.disabledReason}. AI features are hidden`);

if (!state.pool) {
  log.warn('[startup] DATABASE_URL is not set: /readyz will report not ready and the API returns 503. ' +
    'Link a VibeHub postgres component to this service (or set DATABASE_URL locally).');
}

async function runMigrations() {
  // Retry so the pod recovers by itself if Postgres starts after the app.
  for (let attempt = 1; !state.migrated && !state.draining; attempt += 1) {
    try {
      await migrate(state.pool, log);
      state.migrated = true;
      log.info('[startup] database ready');
    } catch (err) {
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
      log.error(`[startup] migration attempt ${attempt} failed: ${err.message}; retrying in ${delay} ms`);
      await new Promise((r) => setTimeout(r, delay).unref());
    }
  }
}

const app = createApp(state, log);
const server = app.listen(config.port, () => {
  log.info(`[startup] listening on :${config.port}`);
  if (state.pool) runMigrations();
});
server.keepAliveTimeout = 65000;

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  state.draining = true;
  log.info(`[shutdown] ${signal} received, draining connections`);
  const force = setTimeout(() => {
    log.error('[shutdown] grace period exceeded, exiting');
    process.exit(1);
  }, config.shutdownTimeoutMs);
  force.unref();
  server.close(async () => {
    try {
      if (state.pool) await state.pool.end();
    } catch (err) {
      log.error(`[shutdown] closing pool: ${err.message}`);
    }
    log.info('[shutdown] done');
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

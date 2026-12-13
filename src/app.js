'use strict';

const path = require('path');
const express = require('express');
const { HttpError, roleMiddleware, errorMiddleware } = require('./http');
const { ROLE_LABELS, PERMISSIONS } = require('./domain/roles');
const { REQUIREMENT_STATUS, TEST_STATUS } = require('./domain/status');
const { PRIORITIES, SPRINT_STATES } = require('./domain/validate');
require('./db'); // registers pg type parsers (DATE as 'YYYY-MM-DD') before any query runs

/**
 * Builds the Express app.
 * state: { pool, migrated: boolean, draining: boolean } — mutated by server.js.
 */
function createApp(state, log = console) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    next();
  });

  // Health endpoints: registered first, no auth, no role.
  app.get('/healthz', (_req, res) => res.status(200).json({ status: 'ok' }));

  app.get('/readyz', async (_req, res) => {
    if (state.draining) return res.status(503).json({ status: 'draining' });
    if (!state.pool) {
      return res.status(503).json({ status: 'not_ready', reason: 'DATABASE_URL is not set (link a postgres component)' });
    }
    if (!state.migrated) return res.status(503).json({ status: 'not_ready', reason: 'migrations pending' });
    try {
      await state.pool.query('SELECT 1');
      return res.status(200).json({ status: 'ready' });
    } catch (err) {
      log.error(`[readyz] database check failed: ${err.message}`);
      return res.status(503).json({ status: 'not_ready', reason: 'database unreachable' });
    }
  });

  const getDb = () => {
    if (!state.pool) {
      throw new HttpError(503, 'Database not configured: link a VibeHub postgres component so DATABASE_URL is injected');
    }
    if (!state.migrated) throw new HttpError(503, 'Database is starting up, try again shortly');
    return state.pool;
  };

  /** AI client from state (null/disabled when VK_LLM_* is not configured). */
  const getAi = (required = true) => {
    const ai = state.ai && state.ai.enabled ? state.ai : null;
    if (!ai && required) {
      throw new HttpError(503, 'AI assistant is not enabled for this service (VibeHub AI gateway is off)');
    }
    return ai;
  };

  const api = express.Router();
  api.use(express.json({ limit: '100kb' }));
  api.use(roleMiddleware);
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  api.get('/meta', (_req, res) => {
    res.json({
      roles: ROLE_LABELS,
      permissions: PERMISSIONS,
      priorities: PRIORITIES,
      sprint_states: SPRINT_STATES,
      requirement_statuses: Object.values(REQUIREMENT_STATUS),
      test_statuses: Object.values(TEST_STATUS),
      database: Boolean(state.pool),
      ai: { enabled: Boolean(getAi(false)) },
    });
  });

  api.use(require('./routes/projects')(getDb));
  api.use(require('./routes/requirements')(getDb));
  api.use(require('./routes/tests')(getDb));
  api.use(require('./routes/sprints')(getDb));
  api.use(require('./routes/ai')(getDb, getAi));
  api.use((_req, _res, next) => next(new HttpError(404, 'Not found')));

  app.use('/api', api);
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: '5m' }));
  app.use(errorMiddleware(log));
  return app;
}

module.exports = { createApp };

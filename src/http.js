'use strict';

const { parseRole, can } = require('./domain/roles');
const { ValidationError } = require('./domain/validate');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const notFound = (what) => new HttpError(404, `${what} not found`);
const conflict = (message) => new HttpError(409, message);

/** Wraps an async route handler so rejections reach the error middleware. */
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Reads X-Role into req.role (null when absent/unknown). */
function roleMiddleware(req, _res, next) {
  req.role = parseRole(req.get('X-Role'));
  next();
}

function requirePermission(permission) {
  return (req, _res, next) => {
    if (!req.role) return next(new HttpError(401, 'Select a role (X-Role header: pm, ba or qa)'));
    if (!can(req.role, permission)) {
      return next(new HttpError(403, `Role '${req.role}' is not allowed to perform '${permission}'`));
    }
    return next();
  };
}

function errorMiddleware(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    if (err instanceof ValidationError || err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    if (err && (err.name === 'AiError' || err.name === 'AiOutputError')) {
      if (err.name === 'AiOutputError') log.error(`[ai] unusable model output: ${err.message}`);
      return res.status(err.status).json({ error: err.message });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Malformed JSON body' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large' });
    }
    // Postgres errors
    if (err && err.code === '23503') return res.status(400).json({ error: 'Referenced record does not exist' });
    if (err && err.code === '23514') return res.status(400).json({ error: 'Value violates a data rule' });
    if (err && (err.code === '22007' || err.code === '22008')) {
      return res.status(400).json({ error: 'Invalid date' });
    }
    if (err && (err.code === 'ECONNREFUSED' || err.code === '57P01' || err.code === 'ETIMEDOUT')) {
      log.error(`[db] ${err.code}: ${err.message}`);
      return res.status(503).json({ error: 'Database unavailable' });
    }
    log.error(`[http] ${req.method} ${req.originalUrl} failed: ${err && err.stack ? err.stack : err}`);
    return res.status(500).json({ error: 'Internal server error' });
  };
}

module.exports = { HttpError, notFound, conflict, ah, roleMiddleware, requirePermission, errorMiddleware };

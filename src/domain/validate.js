'use strict';

class ValidationError extends Error {
  constructor(details) {
    super('Validation failed');
    this.status = 400;
    this.details = details;
  }
}

const PRIORITIES = Object.freeze(['low', 'medium', 'high', 'critical']);
const SPRINT_STATES = Object.freeze(['planned', 'active', 'completed']);
const STEP_RESULTS = Object.freeze(['pass', 'fail']);

/**
 * True for a real calendar day in strict 'YYYY-MM-DD' form. Date.parse alone is not enough:
 * it accepts '2026-02-31' (rolls over to March 3), which Postgres then rejects.
 */
function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Tiny schema validator: rules = { field: { type, required, max, enum, min } }.
 * Unknown fields are dropped. With partial=true, required is ignored (PATCH).
 */
function validate(body, rules, { partial = false } = {}) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const out = {};
  const errors = [];

  for (const [field, rule] of Object.entries(rules)) {
    const present = Object.prototype.hasOwnProperty.call(input, field) && input[field] !== undefined;
    if (!present) {
      if (rule.required && !partial) errors.push({ field, message: 'is required' });
      continue;
    }
    let value = input[field];

    if (value === null) {
      if (rule.nullable) {
        out[field] = null;
      } else {
        errors.push({ field, message: 'must not be null' });
      }
      continue;
    }

    switch (rule.type) {
      case 'string': {
        if (typeof value !== 'string') {
          errors.push({ field, message: 'must be a string' });
          continue;
        }
        value = value.trim();
        if (rule.required && value.length === 0) {
          errors.push({ field, message: 'must not be empty' });
          continue;
        }
        if (rule.max && value.length > rule.max) {
          errors.push({ field, message: `must be at most ${rule.max} characters` });
          continue;
        }
        if (rule.enum && !rule.enum.includes(value)) {
          errors.push({ field, message: `must be one of: ${rule.enum.join(', ')}` });
          continue;
        }
        break;
      }
      case 'int': {
        const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
        if (!Number.isInteger(n) || n < (rule.min ?? 1)) {
          errors.push({ field, message: `must be an integer >= ${rule.min ?? 1}` });
          continue;
        }
        value = n;
        break;
      }
      case 'bool': {
        if (typeof value !== 'boolean') {
          errors.push({ field, message: 'must be true or false' });
          continue;
        }
        break;
      }
      case 'date': {
        if (!isCalendarDate(value)) {
          errors.push({ field, message: 'must be a date (YYYY-MM-DD)' });
          continue;
        }
        break;
      }
      default:
        throw new Error(`Unknown rule type ${rule.type}`);
    }
    out[field] = value;
  }

  if (errors.length) throw new ValidationError(errors);
  return out;
}

/** Parses a positive integer route/query id; throws 400 on garbage. */
function parseId(value, field = 'id') {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) {
    throw new ValidationError([{ field, message: 'must be a positive integer' }]);
  }
  return n;
}

module.exports = {
  ValidationError,
  PRIORITIES,
  SPRINT_STATES,
  STEP_RESULTS,
  validate,
  parseId,
  isCalendarDate,
};

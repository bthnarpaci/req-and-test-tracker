'use strict';

/**
 * Role model for the MVP.
 *
 * The client sends its role in the `X-Role` header and the server enforces
 * permissions per action. This is a role SWITCHER for the course demo, not
 * authentication: anyone can pick any role. Real identity should come from the
 * VibeHub auth proxy (pack `vibehub-app-auth`) before this goes beyond a demo.
 */

const ROLES = Object.freeze({
  PM: 'pm',
  BA: 'ba',
  QA: 'qa',
});

const ROLE_LABELS = Object.freeze({
  pm: 'Manager / PM',
  ba: 'Business Analyst',
  qa: 'QA Analyst',
});

const PERMISSIONS = Object.freeze({
  'project:write': [ROLES.PM],
  'epic:write': [ROLES.PM],
  'sprint:write': [ROLES.PM],
  'sprint:scope': [ROLES.PM],
  'requirement:write': [ROLES.BA],
  'testcase:write': [ROLES.QA],
  'testrun:write': [ROLES.QA],
});

function parseRole(value) {
  const v = String(value || '').trim().toLowerCase();
  return Object.values(ROLES).includes(v) ? v : null;
}

function can(role, permission) {
  const allowed = PERMISSIONS[permission];
  return Boolean(allowed && role && allowed.includes(role));
}

module.exports = { ROLES, ROLE_LABELS, PERMISSIONS, parseRole, can };

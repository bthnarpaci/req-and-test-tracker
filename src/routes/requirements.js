'use strict';

const express = require('express');
const { validate, parseId, PRIORITIES, ValidationError } = require('../domain/validate');
const { REQUIREMENT_STATUS } = require('../domain/status');
const { ah, requirePermission, notFound, conflict } = require('../http');
const { setClause } = require('./projects');
const { loadRequirementStatuses, loadTestStatuses } = require('../services/statusLoader');

const REQUIREMENT_RULES = {
  title: { type: 'string', required: true, max: 300 },
  description: { type: 'string', max: 10000 },
  acceptance_criteria: { type: 'string', max: 10000 },
  priority: { type: 'string', enum: PRIORITIES },
};

const BASE_SELECT = `
  SELECT r.*, e.title AS epic_title, e.project_id, s.name AS sprint_name, s.state AS sprint_state
    FROM requirements r
    JOIN epics e ON e.id = r.epic_id
    LEFT JOIN sprints s ON s.id = r.sprint_id`;

async function attachStatuses(db, requirements) {
  const statuses = await loadRequirementStatuses(db, requirements.map((r) => r.id));
  return requirements.map((r) => ({ ...r, ...statuses.get(r.id) }));
}

module.exports = function requirementRoutes(getDb) {
  const r = express.Router();

  /**
   * Filters: project_id, epic_id, sprint_id (number or "none"), priority, status, q (text).
   */
  r.get('/requirements', ah(async (req, res) => {
    const where = [];
    const params = [];
    const add = (clause, value) => {
      params.push(value);
      where.push(clause.replace('?', `$${params.length}`));
    };
    const q = req.query;
    if (q.project_id) add('e.project_id = ?', parseId(q.project_id, 'project_id'));
    if (q.epic_id) add('r.epic_id = ?', parseId(q.epic_id, 'epic_id'));
    if (q.sprint_id === 'none') where.push('r.sprint_id IS NULL');
    else if (q.sprint_id) add('r.sprint_id = ?', parseId(q.sprint_id, 'sprint_id'));
    if (q.priority) {
      if (!PRIORITIES.includes(q.priority)) {
        throw new ValidationError([{ field: 'priority', message: `must be one of: ${PRIORITIES.join(', ')}` }]);
      }
      add('r.priority = ?', q.priority);
    }
    if (q.q) {
      const text = String(q.q).slice(0, 200).replace(/[\\%_]/g, (c) => `\\${c}`);
      params.push(`%${text}%`);
      const n = params.length;
      where.push(`(r.title ILIKE $${n} OR r.description ILIKE $${n} OR r.acceptance_criteria ILIKE $${n})`);
    }
    if (q.include_archived !== '1') where.push('NOT e.archived');

    const statusFilter = q.status;
    if (statusFilter && !Object.values(REQUIREMENT_STATUS).includes(statusFilter)) {
      throw new ValidationError([
        { field: 'status', message: `must be one of: ${Object.values(REQUIREMENT_STATUS).join(', ')}` },
      ]);
    }

    const db = getDb();
    const { rows } = await db.query(
      `${BASE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY r.id DESC LIMIT 500`,
      params,
    );
    let list = await attachStatuses(db, rows);
    if (statusFilter) list = list.filter((item) => item.status === statusFilter);
    res.json(list);
  }));

  r.post('/epics/:id/requirements', requirePermission('requirement:write'), ah(async (req, res) => {
    const epicId = parseId(req.params.id);
    const data = validate(req.body, REQUIREMENT_RULES);
    const db = getDb();
    const epic = await db.query(
      'SELECT e.archived, p.archived AS project_archived FROM epics e JOIN projects p ON p.id = e.project_id WHERE e.id = $1',
      [epicId],
    );
    if (!epic.rows[0]) throw notFound('Epic');
    if (epic.rows[0].archived || epic.rows[0].project_archived) throw conflict('Epic or project is archived');
    const { rows } = await db.query(
      `INSERT INTO requirements (epic_id, title, description, acceptance_criteria, priority)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [epicId, data.title, data.description || '', data.acceptance_criteria || '', data.priority || 'medium'],
    );
    const created = await db.query(`${BASE_SELECT} WHERE r.id = $1`, [rows[0].id]);
    res.status(201).json((await attachStatuses(db, created.rows))[0]);
  }));

  r.get('/requirements/:id', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const db = getDb();
    const { rows } = await db.query(`${BASE_SELECT} WHERE r.id = $1`, [id]);
    if (!rows[0]) throw notFound('Requirement');
    const [requirement] = await attachStatuses(db, rows);

    const cases = await db.query(
      'SELECT * FROM test_cases WHERE requirement_id = $1 ORDER BY id',
      [id],
    );
    const statuses = await loadTestStatuses(db, cases.rows.map((c) => c.id));
    requirement.test_cases = cases.rows.map((c) => ({ ...c, ...statuses.get(c.id) }));
    res.json(requirement);
  }));

  r.patch('/requirements/:id', requirePermission('requirement:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, REQUIREMENT_RULES, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const { sql, values } = setClause(data, 2);
    const db = getDb();
    const upd = await db.query(
      `UPDATE requirements SET ${sql}, updated_at = now() WHERE id = $1 RETURNING id`,
      [id, ...values],
    );
    if (!upd.rows[0]) throw notFound('Requirement');
    const { rows } = await db.query(`${BASE_SELECT} WHERE r.id = $1`, [id]);
    res.json((await attachStatuses(db, rows))[0]);
  }));

  return r;
};

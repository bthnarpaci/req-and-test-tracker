'use strict';

const express = require('express');
const { validate, parseId, SPRINT_STATES, ValidationError } = require('../domain/validate');
const { REQUIREMENT_STATUS, summarizeRequirements } = require('../domain/status');
const { ah, requirePermission, notFound, conflict } = require('../http');
const { setClause } = require('./projects');
const { loadRequirementStatuses } = require('../services/statusLoader');

const SPRINT_RULES = {
  name: { type: 'string', required: true, max: 200 },
  goal: { type: 'string', max: 5000 },
  start_date: { type: 'date', nullable: true },
  end_date: { type: 'date', nullable: true },
  state: { type: 'string', enum: SPRINT_STATES },
};

function assertDates(start, end) {
  if (start && end && end < start) {
    throw new ValidationError([{ field: 'end_date', message: 'must be on or after start_date' }]);
  }
}

async function sprintRequirements(db, sprintId) {
  const { rows } = await db.query(
    `SELECT r.*, e.title AS epic_title FROM requirements r JOIN epics e ON e.id = r.epic_id
      WHERE r.sprint_id = $1 ORDER BY r.id`,
    [sprintId],
  );
  const statuses = await loadRequirementStatuses(db, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, ...statuses.get(r.id) }));
}

module.exports = function sprintRoutes(getDb) {
  const r = express.Router();

  r.get('/projects/:id/sprints', ah(async (req, res) => {
    const projectId = parseId(req.params.id);
    const db = getDb();
    const { rows: sprints } = await db.query(
      `SELECT * FROM sprints WHERE project_id = $1
        ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, start_date NULLS LAST, id`,
      [projectId],
    );
    const { rows: reqs } = await db.query(
      'SELECT id, sprint_id FROM requirements WHERE sprint_id = ANY($1::int[])',
      [sprints.map((s) => s.id)],
    );
    const statuses = await loadRequirementStatuses(db, reqs.map((x) => x.id));
    res.json(sprints.map((s) => ({
      ...s,
      summary: summarizeRequirements(reqs.filter((x) => x.sprint_id === s.id).map((x) => statuses.get(x.id).status)),
    })));
  }));

  r.post('/projects/:id/sprints', requirePermission('sprint:write'), ah(async (req, res) => {
    const projectId = parseId(req.params.id);
    const data = validate(req.body, SPRINT_RULES);
    assertDates(data.start_date, data.end_date);
    const db = getDb();
    const project = await db.query('SELECT archived FROM projects WHERE id = $1', [projectId]);
    if (!project.rows[0]) throw notFound('Project');
    if (project.rows[0].archived) throw conflict('Project is archived');
    const { rows } = await db.query(
      `INSERT INTO sprints (project_id, name, goal, start_date, end_date, state)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [projectId, data.name, data.goal || '', data.start_date || null, data.end_date || null, data.state || 'planned'],
    );
    res.status(201).json(rows[0]);
  }));

  r.patch('/sprints/:id', requirePermission('sprint:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, SPRINT_RULES, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const db = getDb();
    const current = await db.query('SELECT start_date::text, end_date::text FROM sprints WHERE id = $1', [id]);
    if (!current.rows[0]) throw notFound('Sprint');
    const start = data.start_date !== undefined ? data.start_date : current.rows[0].start_date;
    const end = data.end_date !== undefined ? data.end_date : current.rows[0].end_date;
    assertDates(start, end);
    const { sql, values } = setClause(data, 2);
    const { rows } = await db.query(`UPDATE sprints SET ${sql}, updated_at = now() WHERE id = $1 RETURNING *`, [id, ...values]);
    res.json(rows[0]);
  }));

  /** Sprint board: requirements grouped into status columns, with a summary. */
  r.get('/sprints/:id/board', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const db = getDb();
    const { rows } = await db.query('SELECT * FROM sprints WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('Sprint');
    const requirements = await sprintRequirements(db, id);
    const columns = Object.values(REQUIREMENT_STATUS).map((status) => ({
      status,
      requirements: requirements.filter((x) => x.status === status),
    }));
    res.set('Cache-Control', 'no-store').json({
      sprint: rows[0],
      summary: summarizeRequirements(requirements.map((x) => x.status)),
      columns,
    });
  }));

  r.post('/sprints/:id/requirements', requirePermission('sprint:scope'), ah(async (req, res) => {
    const sprintId = parseId(req.params.id);
    const { requirement_id: requirementId } = validate(req.body, { requirement_id: { type: 'int', required: true } });
    const db = getDb();
    const sprint = await db.query('SELECT project_id, state FROM sprints WHERE id = $1', [sprintId]);
    if (!sprint.rows[0]) throw notFound('Sprint');
    if (sprint.rows[0].state === 'completed') throw conflict('Cannot change scope of a completed sprint');
    const reqRow = await db.query(
      `SELECT r.sprint_id, e.project_id, s.state AS current_sprint_state
         FROM requirements r JOIN epics e ON e.id = r.epic_id LEFT JOIN sprints s ON s.id = r.sprint_id
        WHERE r.id = $1`,
      [requirementId],
    );
    if (!reqRow.rows[0]) throw notFound('Requirement');
    if (reqRow.rows[0].project_id !== sprint.rows[0].project_id) {
      throw conflict('Requirement belongs to a different project');
    }
    if (reqRow.rows[0].current_sprint_state === 'completed') {
      throw conflict('Requirement is part of a completed sprint');
    }
    await db.query('UPDATE requirements SET sprint_id = $1, updated_at = now() WHERE id = $2', [sprintId, requirementId]);
    res.status(201).json(await sprintRequirements(db, sprintId));
  }));

  r.delete('/sprints/:id/requirements/:requirementId', requirePermission('sprint:scope'), ah(async (req, res) => {
    const sprintId = parseId(req.params.id);
    const requirementId = parseId(req.params.requirementId, 'requirementId');
    const db = getDb();
    const sprint = await db.query('SELECT state FROM sprints WHERE id = $1', [sprintId]);
    if (!sprint.rows[0]) throw notFound('Sprint');
    if (sprint.rows[0].state === 'completed') throw conflict('Cannot change scope of a completed sprint');
    const { rowCount } = await db.query(
      'UPDATE requirements SET sprint_id = NULL, updated_at = now() WHERE id = $1 AND sprint_id = $2',
      [requirementId, sprintId],
    );
    if (rowCount === 0) throw notFound('Requirement in this sprint');
    res.json(await sprintRequirements(db, sprintId));
  }));

  return r;
};

'use strict';

const express = require('express');
const { validate, parseId, PRIORITIES } = require('../domain/validate');
const { ah, requirePermission, notFound, conflict } = require('../http');

const PROJECT_RULES = {
  name: { type: 'string', required: true, max: 200 },
  description: { type: 'string', max: 5000 },
  archived: { type: 'bool' },
};

const EPIC_RULES = {
  title: { type: 'string', required: true, max: 200 },
  description: { type: 'string', max: 5000 },
  priority: { type: 'string', enum: PRIORITIES },
  archived: { type: 'bool' },
};

const PRIORITY_ORDER = `CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END`;

function includeArchived(req) {
  return req.query.include_archived === '1' || req.query.include_archived === 'true';
}

/** Builds "col = $n" SET clauses for a validated partial update. */
function setClause(fields, startIndex = 1) {
  const keys = Object.keys(fields);
  return {
    sql: keys.map((k, i) => `${k} = $${i + startIndex}`).join(', '),
    values: keys.map((k) => fields[k]),
  };
}

module.exports = function projectRoutes(getDb) {
  const r = express.Router();

  // ---- Projects ----
  r.get('/projects', ah(async (req, res) => {
    const { rows } = await getDb().query(
      `SELECT p.*,
              (SELECT count(*)::int FROM epics e WHERE e.project_id = p.id AND NOT e.archived) AS epic_count,
              (SELECT count(*)::int FROM sprints s WHERE s.project_id = p.id) AS sprint_count
         FROM projects p
        WHERE $1::boolean OR NOT p.archived
        ORDER BY p.archived, p.created_at DESC`,
      [includeArchived(req)],
    );
    res.json(rows);
  }));

  r.post('/projects', requirePermission('project:write'), ah(async (req, res) => {
    const data = validate(req.body, PROJECT_RULES);
    const { rows } = await getDb().query(
      'INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING *',
      [data.name, data.description || ''],
    );
    res.status(201).json(rows[0]);
  }));

  r.get('/projects/:id', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const { rows } = await getDb().query('SELECT * FROM projects WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('Project');
    res.json(rows[0]);
  }));

  r.patch('/projects/:id', requirePermission('project:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, PROJECT_RULES, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const { sql, values } = setClause(data, 2);
    const { rows } = await getDb().query(
      `UPDATE projects SET ${sql}, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, ...values],
    );
    if (!rows[0]) throw notFound('Project');
    res.json(rows[0]);
  }));

  /** Cheap change marker the UI polls to refresh live views only when something changed. */
  r.get('/projects/:id/version', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const { rows } = await getDb().query(
      `SELECT concat_ws('|',
          (SELECT updated_at::text FROM projects WHERE id = $1),
          (SELECT max(updated_at)::text || '/' || count(*) FROM epics WHERE project_id = $1),
          (SELECT max(updated_at)::text || '/' || count(*) FROM sprints WHERE project_id = $1),
          (SELECT max(r.updated_at)::text || '/' || count(*) FROM requirements r
              JOIN epics e ON e.id = r.epic_id WHERE e.project_id = $1),
          (SELECT max(t.updated_at)::text || '/' || count(*) FROM test_cases t
              JOIN requirements r ON r.id = t.requirement_id
              JOIN epics e ON e.id = r.epic_id WHERE e.project_id = $1),
          (SELECT coalesce(max(tr.id), 0)::text || '/' || count(*) FROM test_runs tr
              JOIN test_cases t ON t.id = tr.test_case_id
              JOIN requirements r ON r.id = t.requirement_id
              JOIN epics e ON e.id = r.epic_id WHERE e.project_id = $1),
          (SELECT coalesce(max(id), 0)::text || '/' || count(*) FILTER (WHERE status = 'pending')
              || '/' || coalesce(max(decided_at)::text, '')
             FROM ai_suggestions WHERE project_id = $1)
        ) AS version`,
      [id],
    );
    res.set('Cache-Control', 'no-store').json({ version: rows[0].version });
  }));

  // ---- Epics ----
  r.get('/projects/:id/epics', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const { rows } = await getDb().query(
      `SELECT e.*,
              (SELECT count(*)::int FROM requirements r WHERE r.epic_id = e.id) AS requirement_count
         FROM epics e
        WHERE e.project_id = $1 AND ($2::boolean OR NOT e.archived)
        ORDER BY e.archived, ${PRIORITY_ORDER}, e.created_at`,
      [id, includeArchived(req)],
    );
    res.json(rows);
  }));

  r.post('/projects/:id/epics', requirePermission('epic:write'), ah(async (req, res) => {
    const projectId = parseId(req.params.id);
    const data = validate(req.body, EPIC_RULES);
    const db = getDb();
    const project = await db.query('SELECT archived FROM projects WHERE id = $1', [projectId]);
    if (!project.rows[0]) throw notFound('Project');
    if (project.rows[0].archived) throw conflict('Project is archived');
    const { rows } = await db.query(
      `INSERT INTO epics (project_id, title, description, priority)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [projectId, data.title, data.description || '', data.priority || 'medium'],
    );
    res.status(201).json(rows[0]);
  }));

  r.patch('/epics/:id', requirePermission('epic:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, EPIC_RULES, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const { sql, values } = setClause(data, 2);
    const { rows } = await getDb().query(
      `UPDATE epics SET ${sql}, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, ...values],
    );
    if (!rows[0]) throw notFound('Epic');
    res.json(rows[0]);
  }));

  return r;
};

module.exports.setClause = setClause;

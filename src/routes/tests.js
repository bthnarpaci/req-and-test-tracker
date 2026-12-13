'use strict';

const express = require('express');
const { validate, parseId, ValidationError, STEP_RESULTS } = require('../domain/validate');
const { computeRunStatus } = require('../domain/status');
const { ah, requirePermission, notFound, conflict } = require('../http');
const { setClause } = require('./projects');
const { withTransaction } = require('../db');
const { loadTestStatuses } = require('../services/statusLoader');

const CASE_RULES = {
  title: { type: 'string', required: true, max: 300 },
  description: { type: 'string', max: 10000 },
};
const CASE_PATCH_RULES = { ...CASE_RULES, requirement_id: { type: 'int' } };
const STEP_RULES = {
  action: { type: 'string', required: true, max: 5000 },
  expected_result: { type: 'string', max: 5000 },
  position: { type: 'int' },
};
const RUN_RULES = {
  executed_by: { type: 'string', max: 100 },
  notes: { type: 'string', max: 5000 },
};
const MAX_STEPS = 200;

function validateSteps(steps) {
  if (steps === undefined) return [];
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) {
    throw new ValidationError([{ field: 'steps', message: `must be an array of at most ${MAX_STEPS} steps` }]);
  }
  return steps.map((s, i) => {
    try {
      const { action, expected_result: expected } = validate(s, STEP_RULES);
      return { action, expected_result: expected || '' };
    } catch (err) {
      if (err instanceof ValidationError) {
        throw new ValidationError(err.details.map((d) => ({ ...d, field: `steps[${i}].${d.field}` })));
      }
      throw err;
    }
  });
}

async function insertSteps(client, testCaseId, steps, startPosition = 1) {
  for (let i = 0; i < steps.length; i += 1) {
    await client.query(
      'INSERT INTO test_steps (test_case_id, position, action, expected_result) VALUES ($1, $2, $3, $4)',
      [testCaseId, startPosition + i, steps[i].action, steps[i].expected_result],
    );
  }
}

/** Requirement must exist and belong to a non-archived epic/project. Returns its project_id. */
async function assertWritableRequirement(db, requirementId) {
  const { rows } = await db.query(
    `SELECT e.project_id, e.archived, p.archived AS project_archived
       FROM requirements r JOIN epics e ON e.id = r.epic_id JOIN projects p ON p.id = e.project_id
      WHERE r.id = $1`,
    [requirementId],
  );
  if (!rows[0]) throw notFound('Requirement');
  if (rows[0].archived || rows[0].project_archived) throw conflict('Epic or project is archived');
  return rows[0].project_id;
}

async function caseProjectId(db, testCaseId) {
  const { rows } = await db.query(
    `SELECT e.project_id FROM test_cases t
       JOIN requirements r ON r.id = t.requirement_id JOIN epics e ON e.id = r.epic_id
      WHERE t.id = $1`,
    [testCaseId],
  );
  if (!rows[0]) throw notFound('Test case');
  return rows[0].project_id;
}

async function touchCase(client, testCaseId) {
  await client.query('UPDATE test_cases SET updated_at = now() WHERE id = $1', [testCaseId]);
}

async function renumberSteps(client, testCaseId) {
  await client.query('SET CONSTRAINTS ALL DEFERRED');
  await client.query(
    `UPDATE test_steps s SET position = o.rn
       FROM (SELECT id, row_number() OVER (ORDER BY position, id) AS rn
               FROM test_steps WHERE test_case_id = $1) o
      WHERE s.id = o.id`,
    [testCaseId],
  );
}

async function loadCaseDetail(db, id) {
  const { rows } = await db.query(
    `SELECT t.*, r.title AS requirement_title, r.epic_id, e.project_id
       FROM test_cases t JOIN requirements r ON r.id = t.requirement_id JOIN epics e ON e.id = r.epic_id
      WHERE t.id = $1`,
    [id],
  );
  if (!rows[0]) throw notFound('Test case');
  const testCase = rows[0];

  const [steps, runs] = await Promise.all([
    db.query('SELECT * FROM test_steps WHERE test_case_id = $1 ORDER BY position', [id]),
    db.query('SELECT * FROM test_runs WHERE test_case_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50', [id]),
  ]);
  const runIds = runs.rows.map((r) => r.id);
  const results = runIds.length
    ? await db.query(
        'SELECT * FROM test_step_results WHERE test_run_id = ANY($1::int[]) ORDER BY step_position',
        [runIds],
      )
    : { rows: [] };

  const byRun = new Map(runIds.map((rid) => [rid, []]));
  for (const res of results.rows) byRun.get(res.test_run_id).push(res);

  const stepIds = steps.rows.map((s) => s.id);
  const status = (await loadTestStatuses(db, [id])).get(id);

  testCase.steps = steps.rows;
  testCase.status = status.status;
  testCase.history = runs.rows.map((run) => {
    const runResults = byRun.get(run.id);
    // Same rule as the live status: any fail -> Failed; every current step passed -> Passed.
    return {
      ...run,
      status: computeRunStatus(stepIds, runResults),
      complete: stepIds.every((sid) => runResults.some((x) => x.step_id === sid)),
      results: runResults,
    };
  });
  return testCase;
}

module.exports = function testRoutes(getDb) {
  const r = express.Router();

  r.get('/test-cases', ah(async (req, res) => {
    const params = [];
    const where = [];
    if (req.query.requirement_id) {
      params.push(parseId(req.query.requirement_id, 'requirement_id'));
      where.push(`t.requirement_id = $${params.length}`);
    }
    if (req.query.project_id) {
      params.push(parseId(req.query.project_id, 'project_id'));
      where.push(`e.project_id = $${params.length}`);
    }
    const db = getDb();
    const { rows } = await db.query(
      `SELECT t.*, r.title AS requirement_title
         FROM test_cases t JOIN requirements r ON r.id = t.requirement_id JOIN epics e ON e.id = r.epic_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY t.id DESC LIMIT 500`,
      params,
    );
    const statuses = await loadTestStatuses(db, rows.map((c) => c.id));
    res.json(rows.map((c) => ({ ...c, ...statuses.get(c.id) })));
  }));

  r.post('/requirements/:id/test-cases', requirePermission('testcase:write'), ah(async (req, res) => {
    const requirementId = parseId(req.params.id);
    const data = validate(req.body, CASE_RULES);
    const steps = validateSteps(req.body && req.body.steps);
    const db = getDb();
    await assertWritableRequirement(db, requirementId);
    const id = await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        'INSERT INTO test_cases (requirement_id, title, description) VALUES ($1, $2, $3) RETURNING id',
        [requirementId, data.title, data.description || ''],
      );
      await insertSteps(client, rows[0].id, steps);
      return rows[0].id;
    });
    res.status(201).json(await loadCaseDetail(db, id));
  }));

  r.get('/test-cases/:id', ah(async (req, res) => {
    res.json(await loadCaseDetail(getDb(), parseId(req.params.id)));
  }));

  r.patch('/test-cases/:id', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, CASE_PATCH_RULES, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const db = getDb();
    if (data.requirement_id !== undefined) {
      const [fromProject, toProject] = await Promise.all([
        caseProjectId(db, id),
        assertWritableRequirement(db, data.requirement_id),
      ]);
      if (fromProject !== toProject) throw conflict('Test case can only be linked to a requirement in the same project');
    }
    const { sql, values } = setClause(data, 2);
    const upd = await db.query(`UPDATE test_cases SET ${sql}, updated_at = now() WHERE id = $1 RETURNING id`, [id, ...values]);
    if (!upd.rows[0]) throw notFound('Test case');
    res.json(await loadCaseDetail(db, id));
  }));

  r.delete('/test-cases/:id', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const db = getDb();
    const { rows } = await db.query(
      'DELETE FROM test_cases WHERE id = $1 RETURNING requirement_id',
      [id],
    );
    if (!rows[0]) throw notFound('Test case');
    await db.query('UPDATE requirements SET updated_at = now() WHERE id = $1', [rows[0].requirement_id]);
    res.status(204).end();
  }));

  /** Copies a test case and its ordered steps (not its run history). */
  r.post('/test-cases/:id/copy', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const opts = validate(req.body || {}, { requirement_id: { type: 'int' }, title: { type: 'string', max: 300 } });
    const db = getDb();
    const source = await db.query('SELECT * FROM test_cases WHERE id = $1', [id]);
    if (!source.rows[0]) throw notFound('Test case');
    const src = source.rows[0];
    const targetRequirement = opts.requirement_id || src.requirement_id;
    const [fromProject, toProject] = await Promise.all([
      caseProjectId(db, id),
      assertWritableRequirement(db, targetRequirement),
    ]);
    if (fromProject !== toProject) throw conflict('Copies must stay within the same project');

    const newId = await withTransaction(db, async (client) => {
      const title = (opts.title || `${src.title} (copy)`).slice(0, 300);
      const { rows } = await client.query(
        'INSERT INTO test_cases (requirement_id, title, description) VALUES ($1, $2, $3) RETURNING id',
        [targetRequirement, title, src.description],
      );
      await client.query(
        `INSERT INTO test_steps (test_case_id, position, action, expected_result)
         SELECT $1, position, action, expected_result FROM test_steps WHERE test_case_id = $2`,
        [rows[0].id, id],
      );
      return rows[0].id;
    });
    res.status(201).json(await loadCaseDetail(db, newId));
  }));

  // ---- Steps ----
  r.post('/test-cases/:id/steps', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, STEP_RULES);
    const db = getDb();
    await caseProjectId(db, id);
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        'SELECT count(*)::int AS n FROM test_steps WHERE test_case_id = $1',
        [id],
      );
      const count = rows[0].n;
      if (count >= MAX_STEPS) throw conflict(`A test case can have at most ${MAX_STEPS} steps`);
      const position = Math.min(data.position || count + 1, count + 1);
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      await client.query(
        'UPDATE test_steps SET position = position + 1 WHERE test_case_id = $1 AND position >= $2',
        [id, position],
      );
      await client.query(
        'INSERT INTO test_steps (test_case_id, position, action, expected_result) VALUES ($1, $2, $3, $4)',
        [id, position, data.action, data.expected_result || ''],
      );
      await touchCase(client, id);
    });
    res.status(201).json(await loadCaseDetail(db, id));
  }));

  r.post('/test-cases/:id/steps/reorder', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const stepIds = req.body && req.body.step_ids;
    if (!Array.isArray(stepIds)) throw new ValidationError([{ field: 'step_ids', message: 'must be an array' }]);
    const ids = stepIds.map((s) => parseId(s, 'step_ids'));
    const db = getDb();
    await withTransaction(db, async (client) => {
      const { rows } = await client.query('SELECT id FROM test_steps WHERE test_case_id = $1', [id]);
      const current = new Set(rows.map((x) => x.id));
      if (ids.length !== current.size || new Set(ids).size !== ids.length || !ids.every((x) => current.has(x))) {
        throw new ValidationError([{ field: 'step_ids', message: 'must list every step of the test case exactly once' }]);
      }
      await client.query('SET CONSTRAINTS ALL DEFERRED');
      for (let i = 0; i < ids.length; i += 1) {
        await client.query('UPDATE test_steps SET position = $1 WHERE id = $2', [i + 1, ids[i]]);
      }
      await touchCase(client, id);
    });
    res.json(await loadCaseDetail(db, id));
  }));

  r.patch('/test-steps/:id', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const data = validate(req.body, { action: STEP_RULES.action, expected_result: STEP_RULES.expected_result }, { partial: true });
    if (Object.keys(data).length === 0) throw conflict('Nothing to update');
    const { sql, values } = setClause(data, 2);
    const db = getDb();
    const { rows } = await db.query(`UPDATE test_steps SET ${sql} WHERE id = $1 RETURNING test_case_id`, [id, ...values]);
    if (!rows[0]) throw notFound('Test step');
    await touchCase(db, rows[0].test_case_id);
    res.json(await loadCaseDetail(db, rows[0].test_case_id));
  }));

  r.delete('/test-steps/:id', requirePermission('testcase:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const db = getDb();
    const caseId = await withTransaction(db, async (client) => {
      const { rows } = await client.query('DELETE FROM test_steps WHERE id = $1 RETURNING test_case_id', [id]);
      if (!rows[0]) throw notFound('Test step');
      await renumberSteps(client, rows[0].test_case_id);
      await touchCase(client, rows[0].test_case_id);
      return rows[0].test_case_id;
    });
    res.json(await loadCaseDetail(db, caseId));
  }));

  // ---- Runs ----
  /**
   * Records one execution: results [{ step_id, result: pass|fail, actual_result }].
   * Partial runs are allowed (e.g. stopped at the first failing step).
   */
  r.post('/test-cases/:id/runs', requirePermission('testrun:write'), ah(async (req, res) => {
    const id = parseId(req.params.id);
    const meta = validate(req.body, RUN_RULES);
    const results = req.body && req.body.results;
    if (!Array.isArray(results) || results.length === 0) {
      throw new ValidationError([{ field: 'results', message: 'must contain at least one step result' }]);
    }
    const db = getDb();
    await caseProjectId(db, id);
    const runId = await withTransaction(db, async (client) => {
      const { rows: steps } = await client.query(
        'SELECT id, position, action FROM test_steps WHERE test_case_id = $1 FOR SHARE',
        [id],
      );
      const stepById = new Map(steps.map((s) => [s.id, s]));
      const seen = new Set();
      const clean = results.map((item, i) => {
        const v = validate(item, {
          step_id: { type: 'int', required: true },
          result: { type: 'string', required: true, enum: STEP_RESULTS },
          actual_result: { type: 'string', max: 5000 },
        });
        if (!stepById.has(v.step_id)) {
          throw new ValidationError([{ field: `results[${i}].step_id`, message: 'is not a step of this test case' }]);
        }
        if (seen.has(v.step_id)) {
          throw new ValidationError([{ field: `results[${i}].step_id`, message: 'is listed twice' }]);
        }
        seen.add(v.step_id);
        return v;
      });
      const run = await client.query(
        'INSERT INTO test_runs (test_case_id, executed_by, notes) VALUES ($1, $2, $3) RETURNING id',
        [id, meta.executed_by || '', meta.notes || ''],
      );
      for (const v of clean) {
        const step = stepById.get(v.step_id);
        await client.query(
          `INSERT INTO test_step_results (test_run_id, step_id, step_position, step_action, result, actual_result)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [run.rows[0].id, step.id, step.position, step.action, v.result, v.actual_result || ''],
        );
      }
      return run.rows[0].id;
    });
    const detail = await loadCaseDetail(db, id);
    res.status(201).json({ run_id: runId, ...detail });
  }));

  return r;
};

'use strict';

const { computeTestStatus, computeRequirementStatus } = require('../domain/status');

/**
 * Loads current status for many test cases in 3 queries.
 * @returns Map<testCaseId, { status, stepCount, lastRunAt, lastRunId }>
 */
async function loadTestStatuses(db, testCaseIds) {
  const ids = [...new Set(testCaseIds.map(Number))];
  const result = new Map();
  if (ids.length === 0) return result;

  const [steps, runs] = await Promise.all([
    db.query('SELECT id, test_case_id FROM test_steps WHERE test_case_id = ANY($1::int[])', [ids]),
    db.query(
      `SELECT DISTINCT ON (test_case_id) id, test_case_id, created_at
         FROM test_runs WHERE test_case_id = ANY($1::int[])
        ORDER BY test_case_id, created_at DESC, id DESC`,
      [ids],
    ),
  ]);

  const runIds = runs.rows.map((r) => r.id);
  const results = runIds.length
    ? await db.query(
        'SELECT test_run_id, step_id, result FROM test_step_results WHERE test_run_id = ANY($1::int[])',
        [runIds],
      )
    : { rows: [] };

  const stepsByCase = new Map(ids.map((id) => [id, []]));
  for (const s of steps.rows) stepsByCase.get(s.test_case_id).push(s.id);

  const resultsByRun = new Map(runIds.map((id) => [id, []]));
  for (const r of results.rows) resultsByRun.get(r.test_run_id).push(r);

  const runByCase = new Map(runs.rows.map((r) => [r.test_case_id, r]));

  for (const id of ids) {
    const stepIds = stepsByCase.get(id);
    const run = runByCase.get(id);
    result.set(id, {
      status: computeTestStatus(stepIds, run ? resultsByRun.get(run.id) : null),
      stepCount: stepIds.length,
      lastRunAt: run ? run.created_at : null,
      lastRunId: run ? run.id : null,
    });
  }
  return result;
}

/**
 * Loads status for many requirements.
 * @returns Map<requirementId, { status, tests: {total, passed, failed, notRun} }>
 */
async function loadRequirementStatuses(db, requirementIds) {
  const ids = [...new Set(requirementIds.map(Number))];
  const out = new Map();
  if (ids.length === 0) return out;

  const { rows: cases } = await db.query(
    'SELECT id, requirement_id FROM test_cases WHERE requirement_id = ANY($1::int[])',
    [ids],
  );
  const testStatuses = await loadTestStatuses(db, cases.map((c) => c.id));

  const byReq = new Map(ids.map((id) => [id, []]));
  for (const c of cases) byReq.get(c.requirement_id).push(testStatuses.get(c.id).status);

  for (const id of ids) {
    const statuses = byReq.get(id);
    out.set(id, {
      status: computeRequirementStatus(statuses),
      tests: {
        total: statuses.length,
        passed: statuses.filter((s) => s === 'Passed').length,
        failed: statuses.filter((s) => s === 'Failed').length,
        notRun: statuses.filter((s) => s === 'Not Run').length,
      },
    });
  }
  return out;
}

module.exports = { loadTestStatuses, loadRequirementStatuses };

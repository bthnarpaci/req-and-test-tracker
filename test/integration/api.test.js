'use strict';

/**
 * End-to-end API tests against a REAL Postgres.
 * Requires TEST_DATABASE_URL (deliberately not DATABASE_URL): the test wipes the
 * public schema of that database. Skipped when the variable is absent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openTestPool, resetSchema } = require('../helpers/testDb');
const { migrate } = require('../../src/migrations');
const { createApp } = require('../../src/app');

const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} };

test.describe('API (Postgres)', { skip: url ? false : 'TEST_DATABASE_URL not set' }, () => {
  let pool;
  let server;
  let base;

  async function call(method, path, { role, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (role) headers['x-role'] = role;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const ok = async (promise, status = 200) => {
    const res = await promise;
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body;
  };

  test.before(async () => {
    pool = openTestPool(url); // throws before connecting unless url is a local *test* database
    await resetSchema(pool, url);
    await migrate(pool, silent);
    await migrate(pool, silent); // idempotent
    const app = createApp({ pool, migrated: true, draining: false }, silent);
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
  });

  let project;
  let epic;
  let requirement;
  let testCase;

  test.it('health and readiness report ready', async () => {
    assert.equal((await call('GET', '/healthz')).status, 200);
    assert.equal((await call('GET', '/readyz')).status, 200);
  });

  test.it('enforces roles on writes', async () => {
    assert.equal((await call('POST', '/api/projects', { body: { name: 'X' } })).status, 401);
    assert.equal((await call('POST', '/api/projects', { role: 'qa', body: { name: 'X' } })).status, 403);
    assert.equal((await call('POST', '/api/projects', { role: 'pm', body: { name: '' } })).status, 400);
  });

  test.it('PM creates, edits and archives projects and epics with priority', async () => {
    project = await ok(call('POST', '/api/projects', { role: 'pm', body: { name: 'Tracker', description: 'demo' } }), 201);
    const edited = await ok(call('PATCH', `/api/projects/${project.id}`, { role: 'pm', body: { name: 'Tracker v2' } }));
    assert.equal(edited.name, 'Tracker v2');

    epic = await ok(call('POST', `/api/projects/${project.id}/epics`, { role: 'pm', body: { title: 'Login', priority: 'high' } }), 201);
    await ok(call('POST', `/api/projects/${project.id}/epics`, { role: 'pm', body: { title: 'Reports', priority: 'critical' } }), 201);
    const low = await ok(call('POST', `/api/projects/${project.id}/epics`, { role: 'pm', body: { title: 'Later', priority: 'low' } }), 201);

    const epics = await ok(call('GET', `/api/projects/${project.id}/epics`));
    assert.deepEqual(epics.map((e) => e.priority), ['critical', 'high', 'low']);

    await ok(call('PATCH', `/api/epics/${low.id}`, { role: 'pm', body: { archived: true } }));
    assert.equal((await ok(call('GET', `/api/projects/${project.id}/epics`))).length, 2);
    assert.equal((await ok(call('GET', `/api/projects/${project.id}/epics?include_archived=1`))).length, 3);

    // archived epic blocks new requirements
    const blocked = await call('POST', `/api/epics/${low.id}/requirements`, { role: 'ba', body: { title: 'nope' } });
    assert.equal(blocked.status, 409);
  });

  test.it('BA writes requirements with acceptance criteria; filtering works', async () => {
    assert.equal((await call('POST', `/api/epics/${epic.id}/requirements`, { role: 'pm', body: { title: 'x' } })).status, 403);
    requirement = await ok(call('POST', `/api/epics/${epic.id}/requirements`, {
      role: 'ba',
      body: { title: 'User can log in', acceptance_criteria: 'Given valid credentials...', priority: 'high' },
    }), 201);
    assert.equal(requirement.status, 'Waiting for Tests');

    const other = await ok(call('POST', `/api/epics/${epic.id}/requirements`, { role: 'ba', body: { title: 'Password reset' } }), 201);
    const updated = await ok(call('PATCH', `/api/requirements/${other.id}`, { role: 'ba', body: { acceptance_criteria: 'Email is sent' } }));
    assert.equal(updated.acceptance_criteria, 'Email is sent');

    const byText = await ok(call('GET', `/api/requirements?project_id=${project.id}&q=log%20in`));
    assert.deepEqual(byText.map((r) => r.id), [requirement.id]);
    const byPriority = await ok(call('GET', `/api/requirements?project_id=${project.id}&priority=high`));
    assert.deepEqual(byPriority.map((r) => r.id), [requirement.id]);
    assert.equal((await call('GET', '/api/requirements?status=Bogus')).status, 400);
  });

  test.it('QA creates a test case with ordered steps, edits steps and copies it', async () => {
    testCase = await ok(call('POST', `/api/requirements/${requirement.id}/test-cases`, {
      role: 'qa',
      body: {
        title: 'Valid login',
        steps: [
          { action: 'Open login page', expected_result: 'Form visible' },
          { action: 'Submit credentials', expected_result: 'Dashboard shown' },
        ],
      },
    }), 201);
    assert.deepEqual(testCase.steps.map((s) => s.position), [1, 2]);
    assert.equal(testCase.status, 'Not Run');

    // insert at position 2
    testCase = await ok(call('POST', `/api/test-cases/${testCase.id}/steps`, {
      role: 'qa', body: { action: 'Type username', position: 2 },
    }), 201);
    assert.deepEqual(testCase.steps.map((s) => s.action), ['Open login page', 'Type username', 'Submit credentials']);

    // reorder: reverse
    const reversed = testCase.steps.map((s) => s.id).reverse();
    testCase = await ok(call('POST', `/api/test-cases/${testCase.id}/steps/reorder`, { role: 'qa', body: { step_ids: reversed } }));
    assert.deepEqual(testCase.steps.map((s) => s.id), reversed);
    assert.deepEqual(testCase.steps.map((s) => s.position), [1, 2, 3]);

    // delete middle step -> positions renumbered
    testCase = await ok(call('DELETE', `/api/test-steps/${testCase.steps[1].id}`, { role: 'qa' }));
    assert.deepEqual(testCase.steps.map((s) => s.position), [1, 2]);

    const copy = await ok(call('POST', `/api/test-cases/${testCase.id}/copy`, { role: 'qa', body: {} }), 201);
    assert.equal(copy.title, 'Valid login (copy)');
    assert.deepEqual(copy.steps.map((s) => s.action), testCase.steps.map((s) => s.action));
    assert.notDeepEqual(copy.steps.map((s) => s.id), testCase.steps.map((s) => s.id));
    assert.equal(copy.history.length, 0);

    const req = await ok(call('GET', `/api/requirements/${requirement.id}`));
    assert.equal(req.test_cases.length, 2);
  });

  test.it('applies status rules through runs; history is kept', async () => {
    const reqDetail = await ok(call('GET', `/api/requirements/${requirement.id}`));
    const [a, b] = reqDetail.test_cases;
    const caseA = await ok(call('GET', `/api/test-cases/${a.id}`));
    const caseB = await ok(call('GET', `/api/test-cases/${b.id}`));
    const run = (c, results) => call('POST', `/api/test-cases/${c.id}/runs`, {
      role: 'qa',
      body: { executed_by: 'qa1', results: c.steps.map((s, i) => ({ step_id: s.id, result: results[i] })) },
    });

    assert.equal((await call('POST', `/api/test-cases/${a.id}/runs`, { role: 'pm', body: { results: [] } })).status, 403);
    assert.equal((await call('POST', `/api/test-cases/${a.id}/runs`, {
      role: 'qa', body: { results: [{ step_id: caseB.steps[0].id, result: 'pass' }] },
    })).status, 400);

    // A passes, B not run -> Waiting for Tests
    const afterA = (await run(caseA, ['pass', 'pass'])).body;
    assert.equal(afterA.status, 'Passed');
    assert.equal((await ok(call('GET', `/api/requirements/${requirement.id}`))).status, 'Waiting for Tests');

    // B fails one step -> test Failed, requirement Failed
    const afterB = (await run(caseB, ['pass', 'fail'])).body;
    assert.equal(afterB.status, 'Failed');
    assert.equal((await ok(call('GET', `/api/requirements/${requirement.id}`))).status, 'Failed');

    // B re-run all pass -> requirement Verified, history has 2 runs
    const rerun = (await run(caseB, ['pass', 'pass'])).body;
    assert.equal(rerun.status, 'Passed');
    assert.equal(rerun.history.length, 2);
    assert.deepEqual(rerun.history.map((h) => h.status), ['Passed', 'Failed']);
    assert.equal((await ok(call('GET', `/api/requirements/${requirement.id}`))).status, 'Verified');

    const verified = await ok(call('GET', `/api/requirements?project_id=${project.id}&status=Verified`));
    assert.deepEqual(verified.map((r) => r.id), [requirement.id]);

    // Adding a step invalidates the pass -> Waiting for Tests again
    await ok(call('POST', `/api/test-cases/${b.id}/steps`, { role: 'qa', body: { action: 'Log out' } }), 201);
    assert.equal((await ok(call('GET', `/api/requirements/${requirement.id}`))).status, 'Waiting for Tests');
  });

  test.it('PM manages sprints, scope and the board', async () => {
    const sprint = await ok(call('POST', `/api/projects/${project.id}/sprints`, {
      role: 'pm', body: { name: 'Sprint 1', start_date: '2026-12-01', end_date: '2026-12-14' },
    }), 201);
    assert.equal(sprint.state, 'planned');
    assert.equal((await call('POST', `/api/projects/${project.id}/sprints`, {
      role: 'pm', body: { name: 'Bad', start_date: '2026-12-10', end_date: '2026-12-01' },
    })).status, 400);

    assert.equal((await call('POST', `/api/sprints/${sprint.id}/requirements`, { role: 'ba', body: { requirement_id: requirement.id } })).status, 403);
    await ok(call('POST', `/api/sprints/${sprint.id}/requirements`, { role: 'pm', body: { requirement_id: requirement.id } }), 201);

    const board = await ok(call('GET', `/api/sprints/${sprint.id}/board`));
    assert.equal(board.summary.total, 1);
    const col = board.columns.find((c) => c.status === 'Waiting for Tests');
    assert.deepEqual(col.requirements.map((r) => r.id), [requirement.id]);

    const inSprint = await ok(call('GET', `/api/requirements?sprint_id=${sprint.id}`));
    assert.equal(inSprint.length, 1);
    const backlog = await ok(call('GET', `/api/requirements?project_id=${project.id}&sprint_id=none`));
    assert.ok(!backlog.some((r) => r.id === requirement.id));

    await ok(call('PATCH', `/api/sprints/${sprint.id}`, { role: 'pm', body: { state: 'active' } }));
    const sprints = await ok(call('GET', `/api/projects/${project.id}/sprints`));
    assert.equal(sprints[0].state, 'active');
    assert.equal(sprints[0].summary.total, 1);

    await ok(call('DELETE', `/api/sprints/${sprint.id}/requirements/${requirement.id}`, { role: 'pm' }));
    assert.equal((await ok(call('GET', `/api/sprints/${sprint.id}/board`))).summary.total, 0);

    await ok(call('PATCH', `/api/sprints/${sprint.id}`, { role: 'pm', body: { state: 'completed' } }));
    assert.equal((await call('POST', `/api/sprints/${sprint.id}/requirements`, {
      role: 'pm', body: { requirement_id: requirement.id },
    })).status, 409);
  });

  test.it('version marker changes when data changes', async () => {
    const v1 = (await ok(call('GET', `/api/projects/${project.id}/version`))).version;
    await ok(call('PATCH', `/api/requirements/${requirement.id}`, { role: 'ba', body: { priority: 'critical' } }));
    const v2 = (await ok(call('GET', `/api/projects/${project.id}/version`))).version;
    assert.notEqual(v1, v2);
  });

  test.it('archived project rejects new epics and hides from default list', async () => {
    await ok(call('PATCH', `/api/projects/${project.id}`, { role: 'pm', body: { archived: true } }));
    assert.equal((await call('POST', `/api/projects/${project.id}/epics`, { role: 'pm', body: { title: 'x' } })).status, 409);
    assert.ok(!(await ok(call('GET', '/api/projects'))).some((p) => p.id === project.id));
    assert.ok((await ok(call('GET', '/api/projects?include_archived=1'))).some((p) => p.id === project.id));
  });

  test.it('rejects malformed input safely', async () => {
    assert.equal((await call('GET', '/api/projects/abc')).status, 400);
    assert.equal((await call('GET', '/api/projects/999999')).status, 404);
    const res = await fetch(`${base}/api/projects`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-role': 'pm' }, body: '{bad',
    });
    assert.equal(res.status, 400);
  });
});

test.describe('API without a database', () => {
  test.it('reports not ready and returns 503 instead of pretending', async () => {
    const app = createApp({ pool: null, migrated: false, draining: false }, silent);
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const b = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal((await fetch(`${b}/healthz`)).status, 200);
      assert.equal((await fetch(`${b}/readyz`)).status, 503);
      assert.equal((await fetch(`${b}/api/projects`)).status, 503);
      const page = await fetch(`${b}/`);
      assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

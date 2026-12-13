'use strict';

/**
 * AI assistant flow against a REAL Postgres with a FAKE AI client (no gateway calls, no budget).
 * Same safety guard as the other integration tests (local *test* database only).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openTestPool, resetSchema } = require('../helpers/testDb');
const { migrate } = require('../../src/migrations');
const { createApp } = require('../../src/app');
const { AiError } = require('../../src/ai/client');

const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} };

/** Fake AI: answers from a queue and records what it was asked. */
function fakeAi() {
  const queue = [];
  const calls = [];
  return {
    enabled: true,
    model: 'fake-model',
    queue,
    calls,
    async chat(messages) {
      calls.push(messages);
      const next = queue.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error('fake AI queue is empty');
      return typeof next === 'string' ? next : JSON.stringify(next);
    },
  };
}

test.describe('AI assistant (Postgres + fake AI)', { skip: url ? false : 'TEST_DATABASE_URL not set' }, () => {
  let pool;
  let server;
  let base;
  let ai;
  const state = { pool: null, ai: null, migrated: true, draining: false };
  const ids = {};

  async function call(method, path, { role, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (role) headers['x-role'] = role;
    const res = await fetch(`${base}/api${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const ok = async (p, status = 200) => {
    const res = await p;
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body;
  };
  /** Lets the per-item throttle pass without sleeping in tests. */
  const ageSuggestions = () => pool.query("UPDATE ai_suggestions SET created_at = created_at - interval '1 minute'");

  test.before(async () => {
    pool = openTestPool(url);
    await resetSchema(pool, url);
    await migrate(pool, silent);
    ai = fakeAi();
    state.pool = pool;
    state.ai = ai;
    server = createApp(state, silent).listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;

    ids.project = (await ok(call('POST', '/projects', { role: 'pm', body: { name: 'AI demo' } }), 201)).id;
    ids.epic = (await ok(call('POST', `/projects/${ids.project}/epics`, { role: 'pm', body: { title: 'Auth', priority: 'critical' } }), 201)).id;
    ids.req = (await ok(call('POST', `/epics/${ids.epic}/requirements`, {
      role: 'ba', body: { title: 'User logs in', acceptance_criteria: 'Valid credentials open the dashboard', priority: 'low' },
    }), 201)).id;
    ids.req2 = (await ok(call('POST', `/epics/${ids.epic}/requirements`, { role: 'ba', body: { title: 'Password reset' } }), 201)).id;
    ids.sprint = (await ok(call('POST', `/projects/${ids.project}/sprints`, { role: 'pm', body: { name: 'S1', state: 'active' } }), 201)).id;
  });

  test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
  });

  test.it('reports AI status in /meta without exposing configuration', async () => {
    const meta = await ok(call('GET', '/meta'));
    assert.deepEqual(meta.ai, { enabled: true });
    assert.deepEqual(await ok(call('GET', '/ai/status')), { enabled: true, model: 'fake-model' });
  });

  test.it('enforces roles per suggestion kind before calling the AI', async () => {
    const before = ai.calls.length;
    assert.equal((await call('POST', `/requirements/${ids.req}/ai/test-case-drafts`, { role: 'pm' })).status, 403);
    assert.equal((await call('POST', `/sprints/${ids.sprint}/ai/summary`, { role: 'qa' })).status, 403);
    assert.equal((await call('POST', `/projects/${ids.project}/ai/priority-suggestions`, { role: 'pm' })).status, 403);
    assert.equal((await call('POST', `/requirements/${ids.req}/ai/test-case-drafts`)).status, 401);
    assert.equal(ai.calls.length, before, 'no AI call may happen for a forbidden request');
  });

  test.it('QA drafts test cases: stored as pending, nothing created yet', async () => {
    ai.queue.push({
      test_cases: [
        { title: 'Valid login', description: 'happy path', steps: [
          { action: 'Open /login', expected_result: 'Form visible' },
          { action: 'Submit valid credentials', expected_result: 'Dashboard shown' },
        ] },
        { title: 'Wrong password', steps: [{ action: 'Submit wrong password', expected_result: 'Error shown' }] },
      ],
    });
    const drafts = await ok(call('POST', `/requirements/${ids.req}/ai/test-case-drafts`, { role: 'qa' }), 201);
    assert.equal(drafts.length, 2);
    assert.ok(drafts.every((d) => d.status === 'pending' && d.kind === 'test_case_draft' && d.model === 'fake-model'));
    ids.draftA = drafts[0].id;
    ids.draftB = drafts[1].id;

    // the requirement text reached the model as data
    assert.ok(JSON.stringify(ai.calls.at(-1)).includes('Valid credentials open the dashboard'));
    // nothing applied yet
    assert.equal((await ok(call('GET', `/requirements/${ids.req}`))).test_cases.length, 0);
    const pending = await ok(call('GET', `/projects/${ids.project}/ai/suggestions?requirement_id=${ids.req}`));
    assert.deepEqual(pending.map((p) => p.id).sort(), [ids.draftA, ids.draftB].sort());
  });

  test.it('throttles repeated requests for the same item', async () => {
    const res = await call('POST', `/requirements/${ids.req}/ai/test-case-drafts`, { role: 'qa' });
    assert.equal(res.status, 429);
  });

  test.it('accepting a draft creates the test case with ordered steps; second accept is refused', async () => {
    assert.equal((await call('POST', `/ai/suggestions/${ids.draftA}/accept`, { role: 'ba' })).status, 403);
    const accepted = await ok(call('POST', `/ai/suggestions/${ids.draftA}/accept`, { role: 'qa' }));
    assert.equal(accepted.status, 'accepted');
    const tc = await ok(call('GET', `/test-cases/${accepted.result.test_case_id}`));
    assert.equal(tc.title, 'Valid login');
    assert.deepEqual(tc.steps.map((s) => [s.position, s.action]), [[1, 'Open /login'], [2, 'Submit valid credentials']]);
    assert.equal(tc.status, 'Not Run');

    assert.equal((await call('POST', `/ai/suggestions/${ids.draftA}/accept`, { role: 'qa' })).status, 409);
    assert.equal((await call('POST', `/ai/suggestions/${ids.draftA}/reject`, { role: 'qa' })).status, 409);
  });

  test.it('accepting with an edited payload validates the edit and applies it', async () => {
    const bad = await call('POST', `/ai/suggestions/${ids.draftB}/accept`, {
      role: 'qa', body: { payload: { title: 'Edited', steps: [] } },
    });
    assert.equal(bad.status, 400);
    const accepted = await ok(call('POST', `/ai/suggestions/${ids.draftB}/accept`, {
      role: 'qa',
      body: { payload: { title: 'Wrong password is rejected', steps: [
        { action: 'Submit wrong password', expected_result: 'Error message' },
        { action: 'Check account', expected_result: 'Not locked after one try' },
      ] } },
    }));
    assert.equal(accepted.result.edited, true);
    const tc = await ok(call('GET', `/test-cases/${accepted.result.test_case_id}`));
    assert.equal(tc.title, 'Wrong password is rejected');
    assert.equal(tc.steps.length, 2);
    assert.equal((await ok(call('GET', `/requirements/${ids.req}`))).test_cases.length, 2);
  });

  test.it('rejecting leaves real data untouched', async () => {
    await ageSuggestions();
    ai.queue.push({ test_cases: [{ title: 'Throwaway', steps: [{ action: 'x', expected_result: 'y' }] }] });
    const [draft] = await ok(call('POST', `/requirements/${ids.req}/ai/test-case-drafts`, { role: 'qa' }), 201);
    await ok(call('POST', `/ai/suggestions/${draft.id}/reject`, { role: 'qa' }));
    assert.equal((await ok(call('GET', `/requirements/${ids.req}`))).test_cases.length, 2);
    const all = await ok(call('GET', `/projects/${ids.project}/ai/suggestions?status=all`));
    assert.equal(all.find((s) => s.id === draft.id).status, 'rejected');
  });

  test.it('PM gets a sprint summary; accepting stores it on the sprint; a newer one supersedes the old', async () => {
    assert.equal((await call('POST', `/sprints/${ids.sprint}/ai/summary`, { role: 'pm' })).status, 409, 'empty sprint');
    await ok(call('POST', `/sprints/${ids.sprint}/requirements`, { role: 'pm', body: { requirement_id: ids.req } }), 201);

    ai.queue.push({ summary: 'First draft.', risks: [] });
    const first = await ok(call('POST', `/sprints/${ids.sprint}/ai/summary`, { role: 'pm' }), 201);
    await ageSuggestions();
    ai.queue.push({ summary: 'REQ-1 has two tests, none run yet.', risks: ['No test executed'] });
    const second = await ok(call('POST', `/sprints/${ids.sprint}/ai/summary`, { role: 'pm' }), 201);

    const all = await ok(call('GET', `/projects/${ids.project}/ai/suggestions?status=all&kind=sprint_summary`));
    assert.equal(all.find((s) => s.id === first.id).status, 'rejected');
    assert.equal(all.find((s) => s.id === first.id).decided_by_role, 'system');

    await ok(call('POST', `/ai/suggestions/${second.id}/accept`, { role: 'pm' }));
    const board = await ok(call('GET', `/sprints/${ids.sprint}/board`));
    assert.equal(board.sprint.summary, 'REQ-1 has two tests, none run yet.\n\nRisks:\n- No test executed');
    assert.ok(board.sprint.summary_updated_at);
  });

  test.it('BA gets priority suggestions for known requirements only; accepting changes the priority', async () => {
    ai.queue.push({ suggestions: [
      { requirement_id: ids.req, priority: 'critical', reason: 'Login blocks every other feature' },
      { requirement_id: 999999, priority: 'high', reason: 'hallucinated id' },
      { requirement_id: ids.req2, priority: 'medium', reason: 'unchanged' },
    ] });
    const list = await ok(call('POST', `/projects/${ids.project}/ai/priority-suggestions`, { role: 'ba' }), 201);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].payload, { current: 'low', priority: 'critical', reason: 'Login blocks every other feature' });

    await ok(call('POST', `/ai/suggestions/${list[0].id}/accept`, { role: 'ba' }));
    assert.equal((await ok(call('GET', `/requirements/${ids.req}`))).priority, 'critical');
  });

  test.it('a "no changes" answer creates nothing visible but still counts for the throttle', async () => {
    await ageSuggestions();
    ai.queue.push({ suggestions: [] });
    assert.deepEqual(await ok(call('POST', `/projects/${ids.project}/ai/priority-suggestions`, { role: 'ba' }), 201), []);
    const pending = await ok(call('GET', `/projects/${ids.project}/ai/suggestions?kind=priority&status=all`));
    assert.ok(pending.every((s) => !s.payload.no_changes));
    assert.equal((await call('POST', `/projects/${ids.project}/ai/priority-suggestions`, { role: 'ba' })).status, 429);
  });

  test.it('unusable model output and gateway errors return clean errors and store nothing', async () => {
    await ageSuggestions();
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM ai_suggestions')).rows[0].n;
    const before = await count();

    ai.queue.push('I cannot help with that.');
    assert.equal((await call('POST', `/requirements/${ids.req2}/ai/test-case-drafts`, { role: 'qa' })).status, 502);
    ai.queue.push(new AiError(503, 'AI assistant is temporarily unavailable'));
    const busy = await call('POST', `/requirements/${ids.req2}/ai/test-case-drafts`, { role: 'qa' });
    assert.equal(busy.status, 503);
    assert.equal(busy.body.error, 'AI assistant is temporarily unavailable');
    assert.equal(await count(), before);
  });

  test.it('suggestions show up in the live-refresh version marker', async () => {
    const v1 = (await ok(call('GET', `/projects/${ids.project}/version`))).version;
    await ageSuggestions();
    ai.queue.push({ test_cases: [{ title: 'Reset link', steps: [{ action: 'Request reset', expected_result: 'Mail sent' }] }] });
    await ok(call('POST', `/requirements/${ids.req2}/ai/test-case-drafts`, { role: 'qa' }), 201);
    const v2 = (await ok(call('GET', `/projects/${ids.project}/version`))).version;
    assert.notEqual(v1, v2);
  });

  test.it('with AI disabled every AI route answers 503 and the rest of the app still works', async () => {
    state.ai = { enabled: false, model: null, chat: async () => { throw new Error('must not be called'); } };
    try {
      assert.deepEqual((await ok(call('GET', '/meta'))).ai, { enabled: false });
      assert.equal((await call('POST', `/requirements/${ids.req}/ai/test-case-drafts`, { role: 'qa' })).status, 503);
      assert.equal((await call('POST', `/sprints/${ids.sprint}/ai/summary`, { role: 'pm' })).status, 503);
      assert.equal((await call('POST', `/projects/${ids.project}/ai/priority-suggestions`, { role: 'ba' })).status, 503);
      assert.equal((await call('GET', '/projects')).status, 200);
    } finally {
      state.ai = ai;
    }
  });
});

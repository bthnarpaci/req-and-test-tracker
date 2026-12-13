'use strict';

/**
 * Regression: editing sprint dates "did not save".
 * The DB stored the new dates, but the API returned DATE columns as JS Dates serialised in UTC,
 * so on a server east of UTC "2026-12-08" came back as "2026-12-07T21:00:00.000Z": the UI showed
 * the previous day and the edit form re-saved it a day early.
 *
 * The bug only appears east of UTC, and CI runs in UTC, so pin a +03:00 zone for this file
 * (node --test runs each file in its own process). Must be set before pg parses any value.
 */
process.env.TZ = 'Europe/Istanbul';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openTestPool, resetSchema } = require('../helpers/testDb');
const { migrate } = require('../../src/migrations');
const { createApp } = require('../../src/app');

const url = process.env.TEST_DATABASE_URL;
const silent = { info() {}, warn() {}, error() {} };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

test.describe('Sprint dates (regression)', { skip: url ? false : 'TEST_DATABASE_URL not set' }, () => {
  let pool;
  let server;
  let base;
  let projectId;

  async function call(method, path, body) {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-role': 'pm' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  const dbDates = async (id) => (await pool.query(
    'SELECT start_date::text AS start_date, end_date::text AS end_date FROM sprints WHERE id = $1', [id],
  )).rows[0];
  const listed = async (id) => (await call('GET', `/projects/${projectId}/sprints`)).body.find((s) => s.id === id);

  test.before(async () => {
    assert.equal(new Date('2026-12-08T00:00:00').getTimezoneOffset(), -180, 'test must run at UTC+3');
    pool = openTestPool(url, { max: 3 }); // throws before connecting unless url is a local *test* database
    await resetSchema(pool, url);
    await migrate(pool, silent);
    server = createApp({ pool, migrated: true, draining: false }, silent).listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
    projectId = (await call('POST', '/projects', { name: 'Dates' })).body.id;
  });

  test.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
  });

  test.it('returns sprint dates as plain YYYY-MM-DD days', async () => {
    const created = await call('POST', `/projects/${projectId}/sprints`, {
      name: 'S1', start_date: '2026-12-07', end_date: '2026-12-20',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.start_date, '2026-12-07');
    assert.equal(created.body.end_date, '2026-12-20');
  });

  test.it('saves edited dates and returns them unchanged from every read endpoint', async () => {
    const { body: sprint } = await call('POST', `/projects/${projectId}/sprints`, {
      name: 'S2', start_date: '2026-12-07', end_date: '2026-12-20',
    });

    // Exactly what the edit form sends on Save.
    const saved = await call('PATCH', `/sprints/${sprint.id}`, {
      name: 'S2', state: 'planned', start_date: '2026-12-08', end_date: '2026-12-22', goal: '',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.start_date, '2026-12-08');
    assert.equal(saved.body.end_date, '2026-12-22');

    assert.deepEqual(await dbDates(sprint.id), { start_date: '2026-12-08', end_date: '2026-12-22' });

    const row = await listed(sprint.id);
    assert.equal(row.start_date, '2026-12-08');
    assert.equal(row.end_date, '2026-12-22');

    const board = (await call('GET', `/sprints/${sprint.id}/board`)).body;
    assert.equal(board.sprint.start_date, '2026-12-08');
    assert.equal(board.sprint.end_date, '2026-12-22');
  });

  test.it('re-saving the form without touching dates does not drift them', async () => {
    const { body: sprint } = await call('POST', `/projects/${projectId}/sprints`, {
      name: 'S3', start_date: '2026-12-01', end_date: '2026-12-14',
    });
    for (let i = 0; i < 3; i += 1) {
      const current = await listed(sprint.id);
      assert.match(current.start_date, DAY);
      // The form is pre-filled from the listed values and saved with only the name changed.
      const res = await call('PATCH', `/sprints/${sprint.id}`, {
        name: `S3 rename ${i}`, state: current.state,
        start_date: current.start_date, end_date: current.end_date, goal: current.goal,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    assert.deepEqual(await dbDates(sprint.id), { start_date: '2026-12-01', end_date: '2026-12-14' });
  });

  test.it('keeps existing behaviour when no dates are given', async () => {
    const created = await call('POST', `/projects/${projectId}/sprints`, { name: 'No dates' });
    assert.equal(created.status, 201);
    assert.equal(created.body.start_date, null);
    assert.equal(created.body.end_date, null);

    // Form with empty date inputs sends null: dates stay empty.
    const blank = await call('PATCH', `/sprints/${created.body.id}`, {
      name: 'No dates', state: 'planned', start_date: null, end_date: null, goal: '',
    });
    assert.equal(blank.status, 200);
    assert.equal(blank.body.start_date, null);

    // Set, then a PATCH that omits dates leaves them alone, then null clears them.
    await call('PATCH', `/sprints/${created.body.id}`, { start_date: '2026-12-10', end_date: '2026-12-24' });
    const omitted = await call('PATCH', `/sprints/${created.body.id}`, { name: 'Renamed' });
    assert.equal(omitted.body.start_date, '2026-12-10');
    assert.equal(omitted.body.end_date, '2026-12-24');
    const cleared = await call('PATCH', `/sprints/${created.body.id}`, { start_date: null, end_date: null });
    assert.deepEqual([cleared.body.start_date, cleared.body.end_date], [null, null]);
  });

  test.it('rejects impossible or reversed dates with 400 (not 500) and keeps the old values', async () => {
    const { body: sprint } = await call('POST', `/projects/${projectId}/sprints`, {
      name: 'S4', start_date: '2026-12-07', end_date: '2026-12-20',
    });
    for (const bad of [
      { start_date: '2026-02-31' },
      { end_date: '2026-13-01' },
      { start_date: '07.12.2026' },
      { end_date: '2026-12-01' }, // before the stored start date
    ]) {
      const res = await call('PATCH', `/sprints/${sprint.id}`, bad);
      assert.equal(res.status, 400, `${JSON.stringify(bad)} -> ${res.status}`);
    }
    assert.equal((await call('POST', `/projects/${projectId}/sprints`, { name: 'x', start_date: '2026-02-31' })).status, 400);
    assert.deepEqual(await dbDates(sprint.id), { start_date: '2026-12-07', end_date: '2026-12-20' });
  });
});

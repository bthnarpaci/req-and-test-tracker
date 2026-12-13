'use strict';

/**
 * Forward-only schema migrations. Each runs once, recorded in schema_migrations.
 * A Postgres advisory lock makes this safe when several replicas start at once.
 */
const MIGRATIONS = [
  {
    id: 1,
    name: 'initial schema',
    sql: `
      CREATE TABLE projects (
        id          SERIAL PRIMARY KEY,
        name        VARCHAR(200) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        archived    BOOLEAN NOT NULL DEFAULT FALSE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE TABLE epics (
        id          SERIAL PRIMARY KEY,
        project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title       VARCHAR(200) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        priority    VARCHAR(10) NOT NULL DEFAULT 'medium'
                    CHECK (priority IN ('low','medium','high','critical')),
        archived    BOOLEAN NOT NULL DEFAULT FALSE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX epics_project_idx ON epics(project_id);

      CREATE TABLE sprints (
        id          SERIAL PRIMARY KEY,
        project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name        VARCHAR(200) NOT NULL,
        goal        TEXT NOT NULL DEFAULT '',
        start_date  DATE,
        end_date    DATE,
        state       VARCHAR(10) NOT NULL DEFAULT 'planned'
                    CHECK (state IN ('planned','active','completed')),
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
      );
      CREATE INDEX sprints_project_idx ON sprints(project_id);

      CREATE TABLE requirements (
        id                  SERIAL PRIMARY KEY,
        epic_id             INTEGER NOT NULL REFERENCES epics(id) ON DELETE CASCADE,
        sprint_id           INTEGER REFERENCES sprints(id) ON DELETE SET NULL,
        title               VARCHAR(300) NOT NULL,
        description         TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        priority            VARCHAR(10) NOT NULL DEFAULT 'medium'
                            CHECK (priority IN ('low','medium','high','critical')),
        created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX requirements_epic_idx ON requirements(epic_id);
      CREATE INDEX requirements_sprint_idx ON requirements(sprint_id);

      CREATE TABLE test_cases (
        id             SERIAL PRIMARY KEY,
        requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
        title          VARCHAR(300) NOT NULL,
        description    TEXT NOT NULL DEFAULT '',
        created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX test_cases_requirement_idx ON test_cases(requirement_id);

      CREATE TABLE test_steps (
        id              SERIAL PRIMARY KEY,
        test_case_id    INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
        position        INTEGER NOT NULL CHECK (position >= 1),
        action          TEXT NOT NULL,
        expected_result TEXT NOT NULL DEFAULT '',
        UNIQUE (test_case_id, position) DEFERRABLE INITIALLY IMMEDIATE
      );

      CREATE TABLE test_runs (
        id           SERIAL PRIMARY KEY,
        test_case_id INTEGER NOT NULL REFERENCES test_cases(id) ON DELETE CASCADE,
        executed_by  VARCHAR(100) NOT NULL DEFAULT '',
        notes        TEXT NOT NULL DEFAULT '',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX test_runs_case_idx ON test_runs(test_case_id, created_at DESC, id DESC);

      CREATE TABLE test_step_results (
        id            SERIAL PRIMARY KEY,
        test_run_id   INTEGER NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
        step_id       INTEGER REFERENCES test_steps(id) ON DELETE SET NULL,
        step_position INTEGER NOT NULL,
        step_action   TEXT NOT NULL,
        result        VARCHAR(4) NOT NULL CHECK (result IN ('pass','fail')),
        actual_result TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX test_step_results_run_idx ON test_step_results(test_run_id);
    `,
  },
  {
    id: 2,
    name: 'ai suggestions and sprint summary',
    sql: `
      -- AI output is stored as a suggestion and only applied when a person accepts it.
      CREATE TABLE ai_suggestions (
        id              SERIAL PRIMARY KEY,
        project_id      INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind            VARCHAR(20) NOT NULL
                        CHECK (kind IN ('test_case_draft','sprint_summary','priority')),
        requirement_id  INTEGER REFERENCES requirements(id) ON DELETE CASCADE,
        sprint_id       INTEGER REFERENCES sprints(id) ON DELETE CASCADE,
        payload         JSONB NOT NULL,
        status          VARCHAR(10) NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','accepted','rejected')),
        model           VARCHAR(200) NOT NULL DEFAULT '',
        created_by_role VARCHAR(10) NOT NULL,
        decided_by_role VARCHAR(10),
        decided_at      TIMESTAMPTZ,
        result          JSONB,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        CHECK (kind <> 'sprint_summary' OR sprint_id IS NOT NULL),
        CHECK (kind = 'sprint_summary' OR requirement_id IS NOT NULL)
      );
      CREATE INDEX ai_suggestions_project_idx ON ai_suggestions(project_id, status, created_at DESC);
      CREATE INDEX ai_suggestions_requirement_idx ON ai_suggestions(requirement_id);
      CREATE INDEX ai_suggestions_sprint_idx ON ai_suggestions(sprint_id);

      ALTER TABLE sprints
        ADD COLUMN summary            TEXT NOT NULL DEFAULT '',
        ADD COLUMN summary_updated_at TIMESTAMPTZ;
    `,
  },
];

const LOCK_KEY = 413_000_001;

async function migrate(pool, log = console) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id         INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query('SELECT id FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO schema_migrations (id, name) VALUES ($1, $2)', [m.id, m.name]);
        await client.query('COMMIT');
        log.info(`[migrate] applied ${m.id} ${m.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    } finally {
      client.release();
    }
  }
}

module.exports = { migrate, MIGRATIONS };

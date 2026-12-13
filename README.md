# Requirement & Test Tracker (CENG413)

A small, stateless web app to track **projects → epics → requirements → test cases**,
plan **sprints**, record **test step results**, and see requirement status on a live
**sprint board**.

- **Stack:** Node.js 22, Express 4, PostgreSQL (`pg`), vanilla HTML/CSS/JS front end (no build step)
- **Runs on:** VibeHub, service `requirement-and-test-tracker-web`, port `8080`
- **Data:** stored only in PostgreSQL (`DATABASE_URL`). Nothing is kept in memory or on container disk between requests.

## Roles

Pick your role in the top-right selector. The server checks the role on every write.

| Role | Can do |
|------|--------|
| **Manager / PM** (`pm`) | Create, edit and archive projects and epics (with priority); create sprints and change their state; add or remove requirements in sprints |
| **Business Analyst** (`ba`) | Create and edit functional requirements and acceptance criteria under an epic |
| **QA Analyst** (`qa`) | Create test cases linked to requirements; add, edit, reorder and delete ordered steps; copy and relink test cases; run tests and record step results |

Everyone can read everything.

> ⚠️ The role selector is a **demo role switch, not authentication**. The browser sends
> the role in the `X-Role` header, so anyone can pick any role. For real users, switch on
> VibeHub's built-in login (`auth_required`, guidance pack `vibehub-app-auth`) and map
> users to roles.

## Status rules

These rules live in one place, [src/domain/status.js](src/domain/status.js), and are covered by unit tests in [test/unit/status.test.js](test/unit/status.test.js).

**Test case**, judged on its latest run:

| Condition | Status |
|-----------|--------|
| Any step in the latest run failed | **Failed** |
| Every current step passed in the latest run | **Passed** |
| Never run, or the latest run has steps without a result (including steps added after the run) | **Not Run** |

**Requirement**, judged on its linked test cases:

| Condition | Status |
|-----------|--------|
| Any linked test is Failed | **Failed** (checked first) |
| Any linked test is Not Run, or the requirement has no tests | **Waiting for Tests** |
| All linked tests are Passed | **Verified** |

Design decisions:
- A requirement with **no tests** is *Waiting for Tests*, not *Verified*. A requirement with nothing tested should not count as verified.
- A QA analyst may stop a run at the first failing step. The partial run counts as *Failed*.
- Older runs stay in the test's history. Each step result also saves the step's text, so the history still reads correctly after a step is edited.

## Features

- **Projects and epics:** create, edit, archive and unarchive; epics have a priority (low / medium / high / critical) and are sorted by it. You cannot add new work under an archived project or epic.
- **Requirements:** create and edit, with acceptance criteria. Filter by epic, sprint or backlog, status, priority and free text. The detail page shows linked tests and their status.
- **Test cases:** create with ordered steps; insert, edit, reorder and delete steps (positions are renumbered automatically); copy to the same or another requirement; relink; delete.
- **Test runs:** record pass/fail and the actual result per step. Run history shows a status per run.
- **Sprints:** create and edit, with state *planned → active → completed*. Add or remove requirements (only from the same project; a completed sprint is locked). The sprint list shows how many requirements are verified, failed and waiting.
- **Sprint board:** requirements grouped into *Waiting for Tests / Verified / Failed* columns.
- **Live refresh:** every 5 seconds the page checks a cheap change marker (`GET /api/projects/:id/version`) and redraws only if something changed. It does not redraw while you are typing or have a form open.

## Run locally

Requirements: Node.js 22+, plus either Docker or a local PostgreSQL 14+.

### Option A: Docker Compose (app + Postgres)

```bash
cp .env.example .env             # then set your own POSTGRES_PASSWORD (and the matching DATABASE_URL)
docker compose up --build
# open http://localhost:8080
```

### Option B: Node directly

```bash
npm ci
cp .env.example .env             # point DATABASE_URL at your Postgres
# load .env into your shell however you prefer, or set the variables directly:
#   PowerShell: $env:DATABASE_URL="postgres://user:pass@localhost:5432/tracker"
#   bash:       export DATABASE_URL=postgres://user:pass@localhost:5432/tracker
npm start                        # http://localhost:8080
```

On startup the app creates the database schema. It holds a Postgres advisory lock while doing so, so several replicas can start at once safely, and it keeps retrying if Postgres is not up yet. Without `DATABASE_URL` the app still starts, but `/readyz` returns **503** and the API returns **503** with an explanation. It never falls back to temporary in-memory data.

### Tests

```bash
npm run test:unit                # status rules, validation, roles (no database needed)

# Integration tests: full API against a REAL Postgres. They wipe the public schema, so use a throwaway DB.
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/tracker_test npm test
```

Integration tests are protected so they cannot wipe real data:
- They read only `TEST_DATABASE_URL`, never `DATABASE_URL`. Without it they are skipped.
- Before opening any connection, [test/helpers/testDb.js](test/helpers/testDb.js) checks that the host is exactly `localhost` or `127.0.0.1` and that the database name contains `test`. Otherwise the suite fails with `Refusing to run integration tests: …` and no SQL is run.
- The check uses pg's own connection-string parser, so tricks such as `…@localhost/tracker_test?host=db.example.com` are caught.
- The schema reset repeats the check right before `DROP SCHEMA`.
- When the check refuses, the test run exits with code 1. Node reports the suite's tests as *cancelled* rather than *failed*, so the summary can show `fail 0`.

## Configuration (environment variables)

| Variable | Default | Notes |
|----------|---------|-------|
| `DATABASE_URL` | none | **Required.** On VibeHub it is injected by the linked `postgres` component. Do not set it by hand there. |
| `PORT` | `8080` | Must match the Dockerfile `EXPOSE` and the VibeHub service port |
| `DB_POOL_MAX` | `5` | Postgres connections per replica |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Grace period for draining connections on `SIGTERM` |

There are no secrets in the code or in the image. `.env` is git-ignored, and `.env.example` contains placeholders only.

## Health and operations

| Endpoint | Meaning |
|----------|---------|
| `GET /healthz` | Liveness check: the process is up. No auth, no database check. |
| `GET /readyz` | Readiness check: `DATABASE_URL` is set, migrations are done and `SELECT 1` succeeds. Returns 503 while shutting down. |

- **Graceful shutdown:** on `SIGTERM` the app reports not ready, stops accepting connections, lets in-flight requests finish, closes the database pool and exits.
- **Stateless:** no sessions, uploads or caches on disk; it is safe to run several replicas. The container also runs with a read-only root filesystem (checked in CI).
- **Resource limits:** set these in VibeHub service settings. Suggested values: CPU request `50m` / limit `500m`; memory request `96Mi` / limit `192Mi`. The image caps the V8 heap at 96 MB (`NODE_OPTIONS=--max-old-space-size=96`) so Node stays under the memory limit. The same limits are set in `docker-compose.yml` for local runs.

## Container

[Dockerfile](Dockerfile):
- Multi-stage build: a dependency stage, then a runtime stage.
- The base image is pinned by version and digest: `node:22.24.0-alpine3.25@sha256:2dcba0c1…`. When the image scan reports fixable findings, update the tag and digest together.
- The runtime stage removes the package managers bundled with the base image (npm/npx, corepack, yarn). The app only runs `node`, and those tools carry their own dependency trees, which is where most image CVEs were found. npm is still used in the dependency stage.
- Dependencies are installed with `npm ci --omit=dev` from the committed `package-lock.json`.
- The app runs as the **non-root** user `1000:1000`, and the app files are root-owned and read-only for that user.
- The process is started in exec form, so Node receives `SIGTERM` directly.

## CI pipeline

[.github/workflows/ci.yml](.github/workflows/ci.yml) runs on pushes and pull requests:

1. **Tests:** `npm ci`, a syntax check, unit tests and integration tests against a Postgres service container.
2. **Security:**
   - `npm audit --omit=dev --audit-level=high`.
   - Trivy filesystem scan (dependency vulnerabilities, committed secrets, Dockerfile misconfiguration). It fails on HIGH or CRITICAL findings.
3. **Image:**
   - Builds the Docker image and checks that it is not configured to run as root.
   - Smoke-tests the container with `--read-only --memory 192m --cpus 0.5`: `/healthz` must return 200, and `/readyz` without a database must return 503.
   - Scans the image with Trivy.

## Deploying on VibeHub

1. **Install and link PostgreSQL** (a project maintainer does this in the VibeHub UI): open the project, go to **Components → Add component → PostgreSQL**, wait until it is **Running**, then **Link to deployment** `requirement-and-test-tracker-web`. This injects `DATABASE_URL`.
2. Set the resource limits above in the service settings.
3. Commit and push to `main`, then build and deploy the service. VibeHub builds from the `main` branch on GitHub.
4. Check `https://requirement-and-test-tracker.okan-uni.atptech.services/readyz`. It should return `{"status":"ready"}`.

## Project layout

```
src/
  server.js            process entry: config, migrations with retry, SIGTERM drain
  app.js               Express app: security headers, /healthz, /readyz, /api router
  config.js            env-only configuration
  db.js, migrations.js pg pool, transactions, advisory-locked schema migrations
  http.js              errors, role middleware, permission guard
  domain/              pure logic: status rules, roles, validation
  services/            status loading (batched queries)
  routes/              projects+epics, requirements, tests (cases/steps/runs), sprints
public/                single-page UI (index.html, app.js, styles.css)
test/unit/             status rules, validation, roles
test/integration/      full API against Postgres
```

## AI usage log

AI was used as a coding assistant. A human team member reviewed and decided every step that commits, pushes, builds or deploys.

| Date | Tool | What it was used for | Human review / outcome |
|------|------|----------------------|------------------------|
| 2026-12-13 | Claude Code (Claude Opus 5.5) in VS Code, with the VibeHub MCP connection | Read the VibeHub platform rules (health probes, stateless design, Dockerfile, database components). Confirmed that the project had no database component yet. | Confirmed that PostgreSQL must be installed and linked by a maintainer in the VibeHub UI. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | Generated the MVP: schema and migrations, REST API, status-rule module, UI, Dockerfile, CI workflow, unit and integration tests, and this README. | Ran 32 tests locally against a real PostgreSQL 16 container (all passed); `npm audit` and a Trivy filesystem scan found no HIGH/CRITICAL issues. Team to review the code before commit. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | Bug "edited sprint dates are not saved". Root cause: `pg` returned `DATE` columns as JS `Date` objects serialised in UTC, so on a server east of UTC the dates came back a day early, and saving the form again shifted them further. Fix: keep `DATE` values as `YYYY-MM-DD` text, reject impossible dates such as `2026-02-31` with 400 instead of 500, and pre-fill the form from the raw value. | Regression tests in `test/integration/sprint-dates.test.js` (pinned to UTC+3) failed without the fix and pass with it; full suite 38/38 passes. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | Added a safety check for integration tests: they refuse to run unless `TEST_DATABASE_URL` points to `localhost` or `127.0.0.1` and a database name containing "test". The check runs before any connection is opened and uses pg's own URL parser, which also catches `?host=` overrides. | 24 unit tests for the check, including a fake connection pool that proves no connection or SQL happens. Manual run against a local non-test "canary" database: refused, and its data survived. Full suite 62/62 passes. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | CI image scan failed with 27 Alpine and 84 Node HIGH/CRITICAL findings. Trivy showed all of them came from the base image (Alpine 3.21.3 packages, plus npm and corepack under `/usr/local/lib/node_modules`) and none from app dependencies. Fix: moved to `node:22.24.0-alpine3.25` pinned by digest, and removed the unused package managers from the runtime stage. Trivy settings were not changed. | The new base image scanned alone has 0 OS findings, but still 35 inside npm. A simulated final filesystem (base minus package managers, plus the app's `node_modules`) scanned with the same Trivy settings shows 0 HIGH/CRITICAL; 83 Node packages including `express` and `pg` were scanned. Tests and `npm audit` pass. Final check is the CI image scan. |

*Add a row for each later AI-assisted change: what was asked, what was accepted or changed, and how it was verified.*

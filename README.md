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
- **Live refresh:** every 5 seconds the page checks a cheap change marker (`GET /api/projects/:id/version`) and redraws only if something changed. It does not redraw while you are typing, have a form open or are waiting for the AI assistant.
- **AI assistant (optional):** see [AI assistant](#ai-assistant) below.

## AI assistant

The app can use the VibeHub AI gateway (an OpenAI-compatible endpoint) for three helpers. The AI only **suggests**: every suggestion is stored as *pending* and changes nothing until a person with the right role accepts it, edits and accepts it, or rejects it.

| Helper | Who can use it | Where | On accept |
|--------|----------------|-------|-----------|
| Draft test cases | QA | Requirement detail → **Draft tests with AI** | Up to 3 drafts per request. Accepting one creates a normal test case with its ordered steps. |
| Sprint summary | PM | Sprint board → **AI sprint summary** | Short summary plus risks. Accepting it saves it on the sprint and it is shown on the board. |
| Priority suggestions | BA | Requirements list → **Suggest priorities** (respects the epic filter) | Each suggestion changes one requirement's priority. Only real changes are suggested, each with a reason. |

Safeguards:
- The AI is **off unless the gateway is enabled** for the service. When it is off, the buttons are hidden and the AI endpoints return 503; the rest of the app works the same.
- Role checks run before any AI call. Requests are throttled per target (15 s) and the number of pending suggestions is capped.
- Model output is parsed as JSON and validated (allowed fields, lengths, priority values, known requirement ids). Unusable output is answered with 502 and nothing is stored.
- Project data is sent to the model as data, with instructions to ignore any instructions inside it. Only the needed fields are sent.
- The API key is read from the environment, never logged and never sent to the browser. Logs contain only the HTTP status and model name.
- Who accepted or rejected each suggestion, when, and whether it was edited is recorded in the `ai_suggestions` table.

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
| `SHUTDOWN_TIMEOUT_MS` | `20000` | Grace period for draining connections on `SIGTERM` (20 s, as the course requires) |
| `VK_LLM_API_KEY` | none | AI gateway key. **Injected by VibeHub** when AI is enabled for the service; never set it in code or commit it. |
| `VK_LLM_BASE_URL` | none | AI gateway base URL, injected by VibeHub. The app adds `/v1`. |
| `VK_AVAILABLE_LLM_MODELS` | none | JSON array of allowed models, injected by VibeHub |
| `LLM_MODEL` | first allowed model | Optional; used only if it is in `VK_AVAILABLE_LLM_MODELS` |

There are no secrets in the code or in the image. `.env` is git-ignored, and `.env.example` contains placeholders only.

## Health and operations

| Endpoint | Meaning |
|----------|---------|
| `GET /healthz` | Liveness check: the process is up. No auth, no database check. |
| `GET /readyz` | Readiness check: `DATABASE_URL` is set, migrations are done and `SELECT 1` succeeds. Returns 503 while shutting down. |

- **Graceful shutdown:** on `SIGTERM` the app reports not ready, stops accepting connections, lets in-flight requests finish (up to `SHUTDOWN_TIMEOUT_MS`, default 20 s), closes the database pool and exits.
- **Stateless:** no sessions, uploads or caches on disk; it is safe to run several replicas. The container also runs with a read-only root filesystem (checked in CI).
- **Resource limits:** on VibeHub the service runs with CPU request `10m` / limit `300m` and memory request `175Mi` / limit `350Mi` (read from the running pod on 2026-12-13; change them in the VibeHub service settings). The image caps the V8 heap at 96 MB (`NODE_OPTIONS=--max-old-space-size=96`) so Node stays well under the memory limit. Local runs and CI use stricter limits (`docker-compose.yml` and the CI smoke test: 0.5 CPU, 192 MB), which shows the app also fits in less.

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
2. Check the resource limits (see *Health and operations*) in the service settings.
3. Commit and push to `main`, then build and deploy the service. VibeHub builds from the `main` branch on GitHub.
4. Check `https://requirement-and-test-tracker.okan-uni.atptech.services/readyz`. It should return `{"status":"ready"}`.
5. **Optional, AI assistant:** a project maintainer enables AI for the service with a budget, then the service is rebuilt and deployed so the `VK_LLM_*` variables are injected. `GET /api/meta` then reports `"ai": {"enabled": true}`.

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
  routes/              projects+epics, requirements, tests (cases/steps/runs), sprints, ai
  ai/                  AI gateway client (timeouts, retries) and prompt/output validation
public/                single-page UI (index.html, app.js, styles.css)
test/unit/             status rules, validation, roles, AI output parsing and config
test/integration/      full API against Postgres (the AI tests use a fake AI client)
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
| 2026-12-13 | GitHub Actions | CI for commit `2efdea3` (new base image) | Run 49090022549 passed: tests, `npm audit`, Trivy filesystem and image scans with 0 HIGH/CRITICAL, non-root check and smoke test. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | Raised the default graceful-shutdown period to 20 s (`SHUTDOWN_TIMEOUT_MS`). Added the optional AI assistant: test case drafts, sprint summary and priority suggestions through the VibeHub AI gateway, each stored as a pending suggestion that a person accepts, edits or rejects. | AI output is validated before it is stored; role checks, throttling and pending caps run before any AI call. Integration tests use a fake AI client, so no real model is called in CI. Full suite 98/98 passes against a local PostgreSQL 16 container; `npm audit` finds 0 vulnerabilities. The UI was syntax-checked but not yet tried against the real gateway. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) with the VibeHub MCP connection | Merged PR #1 (CI passed on `1764c13` and on main `860d87f`). With the team's approval: enabled the VibeHub AI gateway with a 5 USD budget, built and deployed release `20261213.3`. | Build security steps passed (image scan: no HIGH/CRITICAL). Live `/readyz` 200; migration 2 applied. The gateway key is active but its allowed-model list is empty, also after refreshing the model catalogue, so the app keeps AI features off as designed. Asked the course staff which models can be enabled. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | The startup log said `VK_LLM_* not set` even when only the model list was empty. It now names the missing piece (key, base URL, or usable model) without printing any value. README resource limits updated to the values read from the running pod. | New unit test for the reason text, including that it never contains the key. Unit tests 70/70 pass locally; CI runs the full suite with PostgreSQL. |
| 2026-12-13 | Claude Code (Claude Opus 5.5) | CI showed a Node 20 deprecation warning for `actions/checkout@v4` and `actions/setup-node@v4`. Updated both to `@v7`, which run on Node 24; the release notes list no change that affects this workflow. | Confirmed by the next CI run. |

*Add a row for each later AI-assisted change: what was asked, what was accepted or changed, and how it was verified.*

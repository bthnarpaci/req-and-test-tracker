'use strict';

const express = require('express');
const { validate, parseId, PRIORITIES, ValidationError } = require('../domain/validate');
const { can } = require('../domain/roles');
const { summarizeRequirements } = require('../domain/status');
const { ah, HttpError, notFound, conflict } = require('../http');
const { withTransaction } = require('../db');
const { loadRequirementStatuses } = require('../services/statusLoader');
const assist = require('../ai/assist');

/** Who may generate, accept and reject each kind of suggestion. */
const KIND_PERMISSION = Object.freeze({
  test_case_draft: 'testcase:write', // QA
  sprint_summary: 'sprint:write', // PM
  priority: 'requirement:write', // BA
});
const KINDS = Object.keys(KIND_PERMISSION);
const STATUSES = ['pending', 'accepted', 'rejected'];

// Stateless abuse guards (the app is public and AI has a budget): kept in Postgres, so they hold
// across replicas. A tiny race between two simultaneous requests is acceptable here.
const THROTTLE_SECONDS = 15;
const MAX_PENDING_PER_PROJECT = 100;
const MAX_PENDING_DRAFTS_PER_REQUIREMENT = 9;

function assertKindPermission(role, kind) {
  if (!role) throw new HttpError(401, 'Select a role (X-Role header: pm, ba or qa)');
  if (!can(role, KIND_PERMISSION[kind])) {
    throw new HttpError(403, `Role '${role}' cannot handle '${kind}' suggestions`);
  }
}

async function assertNotThrottled(db, projectId, kind, column, targetId) {
  const { rows } = await db.query(
    `SELECT
       (SELECT count(*)::int FROM ai_suggestions WHERE project_id = $1 AND status = 'pending') AS pending,
       EXISTS (SELECT 1 FROM ai_suggestions
                WHERE kind = $2 AND ${column} = $3
                  AND created_at > now() - make_interval(secs => $4)) AS recent`,
    [projectId, kind, targetId, THROTTLE_SECONDS],
  );
  if (rows[0].recent) {
    throw new HttpError(429, `Please wait ${THROTTLE_SECONDS} seconds before asking the AI again for this item`);
  }
  if (rows[0].pending >= MAX_PENDING_PER_PROJECT) {
    throw conflict('Too many pending AI suggestions in this project: accept or reject some first');
  }
}

/** Requirement must exist and be writable; returns { project_id, ...requirement }. */
async function loadWritableRequirement(db, id) {
  const { rows } = await db.query(
    `SELECT r.*, e.project_id, e.archived AS epic_archived, p.archived AS project_archived
       FROM requirements r JOIN epics e ON e.id = r.epic_id JOIN projects p ON p.id = e.project_id
      WHERE r.id = $1`,
    [id],
  );
  if (!rows[0]) throw notFound('Requirement');
  if (rows[0].epic_archived || rows[0].project_archived) throw conflict('Epic or project is archived');
  return rows[0];
}

const LIST_SELECT = `
  SELECT s.id, s.project_id, s.kind, s.requirement_id, s.sprint_id, s.payload, s.status, s.model,
         s.created_by_role, s.decided_by_role, s.decided_at, s.result, s.created_at,
         r.title AS requirement_title, sp.name AS sprint_name
    FROM ai_suggestions s
    LEFT JOIN requirements r ON r.id = s.requirement_id
    LEFT JOIN sprints sp ON sp.id = s.sprint_id`;

async function insertSuggestions(client, rows) {
  const out = [];
  for (const row of rows) {
    const { rows: [inserted] } = await client.query(
      `INSERT INTO ai_suggestions (project_id, kind, requirement_id, sprint_id, payload, model, created_by_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [row.project_id, row.kind, row.requirement_id || null, row.sprint_id || null,
        JSON.stringify(row.payload), row.model || '', row.role],
    );
    out.push(inserted.id);
  }
  return out;
}

async function loadSuggestions(db, ids) {
  if (ids.length === 0) return [];
  const { rows } = await db.query(`${LIST_SELECT} WHERE s.id = ANY($1::int[]) ORDER BY s.id`, [ids]);
  return rows;
}

/** Marks older pending suggestions for the same target as superseded (rejected by 'system'). */
async function supersede(client, kind, column, targetIds) {
  if (targetIds.length === 0) return;
  await client.query(
    `UPDATE ai_suggestions SET status = 'rejected', decided_by_role = 'system', decided_at = now()
      WHERE kind = $1 AND status = 'pending' AND ${column} = ANY($2::int[])`,
    [kind, targetIds],
  );
}

module.exports = function aiRoutes(getDb, getAi) {
  const r = express.Router();

  r.get('/ai/status', (_req, res) => {
    const ai = getAi(false);
    res.json({ enabled: Boolean(ai && ai.enabled), model: ai && ai.enabled ? ai.model : null });
  });

  // ---- generate: test case drafts for a requirement (QA) ----
  r.post('/requirements/:id/ai/test-case-drafts', ah(async (req, res) => {
    assertKindPermission(req.role, 'test_case_draft');
    const requirementId = parseId(req.params.id);
    const db = getDb();
    const ai = getAi();
    const requirement = await loadWritableRequirement(db, requirementId);
    await assertNotThrottled(db, requirement.project_id, 'test_case_draft', 'requirement_id', requirementId);
    const pendingDrafts = await db.query(
      `SELECT count(*)::int AS n FROM ai_suggestions
        WHERE kind = 'test_case_draft' AND status = 'pending' AND requirement_id = $1`,
      [requirementId],
    );
    if (pendingDrafts.rows[0].n >= MAX_PENDING_DRAFTS_PER_REQUIREMENT) {
      throw conflict('Review the pending AI drafts for this requirement first');
    }
    const existing = await db.query('SELECT title FROM test_cases WHERE requirement_id = $1', [requirementId]);

    const text = await ai.chat(assist.testCaseDraftMessages(requirement, existing.rows.map((x) => x.title)),
      { maxTokens: 2500 });
    const drafts = assist.parseTestCaseDrafts(text);

    const ids = await withTransaction(db, (client) => insertSuggestions(client, drafts.map((payload) => ({
      project_id: requirement.project_id, kind: 'test_case_draft', requirement_id: requirementId,
      payload, model: ai.model, role: req.role,
    }))));
    res.status(201).json(await loadSuggestions(db, ids));
  }));

  // ---- generate: sprint summary (PM) ----
  r.post('/sprints/:id/ai/summary', ah(async (req, res) => {
    assertKindPermission(req.role, 'sprint_summary');
    const sprintId = parseId(req.params.id);
    const db = getDb();
    const ai = getAi();
    const { rows: [sprint] } = await db.query(
      'SELECT id, project_id, name, goal, state, start_date, end_date FROM sprints WHERE id = $1',
      [sprintId],
    );
    if (!sprint) throw notFound('Sprint');
    await assertNotThrottled(db, sprint.project_id, 'sprint_summary', 'sprint_id', sprintId);

    const { rows: reqs } = await db.query(
      'SELECT id, title, priority FROM requirements WHERE sprint_id = $1 ORDER BY id',
      [sprintId],
    );
    if (reqs.length === 0) throw conflict('This sprint has no requirements to summarize yet');
    const statuses = await loadRequirementStatuses(db, reqs.map((x) => x.id));
    const withStatus = reqs.map((x) => ({ ...x, ...statuses.get(x.id) }));
    const counts = summarizeRequirements(withStatus.map((x) => x.status));

    const text = await ai.chat(assist.sprintSummaryMessages(sprint, counts, withStatus), { maxTokens: 1200 });
    const payload = assist.parseSprintSummary(text);

    const ids = await withTransaction(db, async (client) => {
      await supersede(client, 'sprint_summary', 'sprint_id', [sprintId]);
      return insertSuggestions(client, [{
        project_id: sprint.project_id, kind: 'sprint_summary', sprint_id: sprintId,
        payload, model: ai.model, role: req.role,
      }]);
    });
    res.status(201).json((await loadSuggestions(db, ids))[0]);
  }));

  // ---- generate: priority suggestions for a project's requirements (BA) ----
  r.post('/projects/:id/ai/priority-suggestions', ah(async (req, res) => {
    assertKindPermission(req.role, 'priority');
    const projectId = parseId(req.params.id);
    const opts = validate(req.body || {}, { epic_id: { type: 'int' } });
    const db = getDb();
    const ai = getAi();
    const { rows: [project] } = await db.query('SELECT archived FROM projects WHERE id = $1', [projectId]);
    if (!project) throw notFound('Project');
    if (project.archived) throw conflict('Project is archived');
    await assertNotThrottled(db, projectId, 'priority', 'project_id', projectId);

    const params = [projectId, assist.LIMITS.maxPriorityInputs];
    let epicFilter = '';
    if (opts.epic_id) {
      params.push(opts.epic_id);
      epicFilter = `AND e.id = $${params.length}`;
    }
    const { rows: reqs } = await db.query(
      `SELECT r.id, r.title, r.description, r.acceptance_criteria, r.priority,
              e.title AS epic_title, e.priority AS epic_priority
         FROM requirements r JOIN epics e ON e.id = r.epic_id
        WHERE e.project_id = $1 AND NOT e.archived ${epicFilter}
        ORDER BY r.id DESC LIMIT $2`,
      params,
    );
    if (reqs.length === 0) throw conflict('There are no requirements to review');
    const statuses = await loadRequirementStatuses(db, reqs.map((x) => x.id));
    const withStatus = reqs.map((x) => ({ ...x, status: statuses.get(x.id).status }));

    const text = await ai.chat(assist.prioritySuggestionMessages(withStatus), { maxTokens: 1500 });
    const suggestions = assist.parsePrioritySuggestions(text, new Map(reqs.map((x) => [x.id, x.priority])));

    const ids = await withTransaction(db, async (client) => {
      await supersede(client, 'priority', 'requirement_id', suggestions.map((s) => s.requirement_id));
      return insertSuggestions(client, suggestions.map((s) => ({
        project_id: projectId, kind: 'priority', requirement_id: s.requirement_id,
        payload: { current: s.current, priority: s.priority, reason: s.reason }, model: ai.model, role: req.role,
      })));
    });
    // Record the request even when nothing was suggested, so the throttle also applies then.
    if (ids.length === 0) {
      await db.query(
        `INSERT INTO ai_suggestions (project_id, kind, requirement_id, payload, status, model,
                                     created_by_role, decided_by_role, decided_at)
         VALUES ($1, 'priority', $2, '{"no_changes":true}', 'rejected', $3, $4, 'system', now())`,
        [projectId, reqs[0].id, ai.model, req.role],
      );
    }
    res.status(201).json(await loadSuggestions(db, ids));
  }));

  // ---- list ----
  r.get('/projects/:id/ai/suggestions', ah(async (req, res) => {
    const projectId = parseId(req.params.id);
    const params = [projectId];
    const where = ['s.project_id = $1', "NOT (s.payload ? 'no_changes')"];
    const status = req.query.status || 'pending';
    if (status !== 'all') {
      if (!STATUSES.includes(status)) {
        throw new ValidationError([{ field: 'status', message: `must be one of: all, ${STATUSES.join(', ')}` }]);
      }
      params.push(status);
      where.push(`s.status = $${params.length}`);
    }
    if (req.query.kind) {
      if (!KINDS.includes(req.query.kind)) {
        throw new ValidationError([{ field: 'kind', message: `must be one of: ${KINDS.join(', ')}` }]);
      }
      params.push(req.query.kind);
      where.push(`s.kind = $${params.length}`);
    }
    if (req.query.requirement_id) {
      params.push(parseId(req.query.requirement_id, 'requirement_id'));
      where.push(`s.requirement_id = $${params.length}`);
    }
    if (req.query.sprint_id) {
      params.push(parseId(req.query.sprint_id, 'sprint_id'));
      where.push(`s.sprint_id = $${params.length}`);
    }
    const { rows } = await getDb().query(
      `${LIST_SELECT} WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT 200`,
      params,
    );
    res.json(rows);
  }));

  // ---- accept (optionally with an edited payload) ----
  r.post('/ai/suggestions/:id/accept', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const edited = req.body && req.body.payload !== undefined ? req.body.payload : undefined;
    const db = getDb();
    const result = await withTransaction(db, async (client) => {
      const { rows: [s] } = await client.query('SELECT * FROM ai_suggestions WHERE id = $1 FOR UPDATE', [id]);
      if (!s) throw notFound('Suggestion');
      assertKindPermission(req.role, s.kind);
      if (s.status !== 'pending') throw conflict(`Suggestion is already ${s.status}`);

      let applied;
      if (s.kind === 'test_case_draft') {
        const draft = assist.validateDraft(edited !== undefined ? edited : s.payload);
        await loadWritableRequirement(client, s.requirement_id);
        const { rows: [tc] } = await client.query(
          'INSERT INTO test_cases (requirement_id, title, description) VALUES ($1, $2, $3) RETURNING id',
          [s.requirement_id, draft.title, draft.description],
        );
        for (let i = 0; i < draft.steps.length; i += 1) {
          await client.query(
            'INSERT INTO test_steps (test_case_id, position, action, expected_result) VALUES ($1, $2, $3, $4)',
            [tc.id, i + 1, draft.steps[i].action, draft.steps[i].expected_result],
          );
        }
        await client.query('UPDATE requirements SET updated_at = now() WHERE id = $1', [s.requirement_id]);
        applied = { test_case_id: tc.id };
      } else if (s.kind === 'sprint_summary') {
        const summary = assist.validateSummary(edited !== undefined ? edited : s.payload);
        const upd = await client.query(
          `UPDATE sprints SET summary = $2, summary_updated_at = now(), updated_at = now()
            WHERE id = $1 RETURNING id`,
          [s.sprint_id, assist.formatSummary(summary)],
        );
        if (!upd.rows[0]) throw notFound('Sprint');
        applied = { sprint_id: s.sprint_id };
      } else {
        const { priority } = validate(edited !== undefined ? edited : s.payload, {
          priority: { type: 'string', required: true, enum: PRIORITIES },
        });
        await loadWritableRequirement(client, s.requirement_id);
        await client.query('UPDATE requirements SET priority = $2, updated_at = now() WHERE id = $1',
          [s.requirement_id, priority]);
        applied = { requirement_id: s.requirement_id, priority };
      }
      applied.edited = edited !== undefined;
      await client.query(
        `UPDATE ai_suggestions SET status = 'accepted', decided_by_role = $2, decided_at = now(), result = $3
          WHERE id = $1`,
        [id, req.role, JSON.stringify(applied)],
      );
      return applied;
    });
    res.json({ id, status: 'accepted', result });
  }));

  // ---- reject ----
  r.post('/ai/suggestions/:id/reject', ah(async (req, res) => {
    const id = parseId(req.params.id);
    const db = getDb();
    const { rows: [s] } = await db.query('SELECT kind, status FROM ai_suggestions WHERE id = $1', [id]);
    if (!s) throw notFound('Suggestion');
    assertKindPermission(req.role, s.kind);
    const upd = await db.query(
      `UPDATE ai_suggestions SET status = 'rejected', decided_by_role = $2, decided_at = now()
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [id, req.role],
    );
    if (!upd.rows[0]) throw conflict(`Suggestion is already ${s.status === 'pending' ? 'decided' : s.status}`);
    res.json({ id, status: 'rejected' });
  }));

  return r;
};

module.exports.KIND_PERMISSION = KIND_PERMISSION;
module.exports.THROTTLE_SECONDS = THROTTLE_SECONDS;

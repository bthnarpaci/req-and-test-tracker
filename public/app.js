'use strict';

/* Requirement & Test Tracker — vanilla JS SPA.
 * All dynamic text is rendered with textContent (no innerHTML with data). */

const state = {
  role: localStorage.getItem('role') || 'pm',
  meta: null,
  projects: [],
  version: null,
  route: null,
};

// ---------- tiny helpers ----------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const $ = (sel) => document.querySelector(sel);
const cls = (s) => String(s).replace(/\s+/g, '-');
const badge = (status) => h('span', { class: `badge ${cls(status)}` }, status);
const prio = (p) => h('span', { class: `badge p-${p}` }, p);
const sprintBadge = (s) => h('span', { class: `badge s-${s}` }, s);
const fmtDate = (d) => (d ? new Date(d).toLocaleString() : '—');
// Sprint dates arrive as plain calendar days ('YYYY-MM-DD'); never pass them through Date(),
// which would shift them by the browser's time zone.
const fmtDay = (d) => (d ? String(d).slice(0, 10) : '—');
const dateInputValue = (d) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : '');
const can = (perm) => Boolean(state.meta && (state.meta.permissions[perm] || []).includes(state.role));

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isError ? ' error' : ''}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, isError ? 6000 : 2500);
}

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-role': state.role },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.details ? ` — ${data.details.map((d) => `${d.field} ${d.message}`).join('; ')}` : '';
    const err = new Error(`${data.error || res.statusText}${detail}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- dialog forms ----------
/**
 * fields: [{ name, label, type: text|textarea|select|date|checkbox, options:[[value,label]], value, required }]
 * onSubmit(values) -> Promise; dialog closes on success, shows error otherwise.
 */
function openForm(title, fields, onSubmit, { submitLabel = 'Save', extra } = {}) {
  const dialog = $('#dialog');
  const form = $('#dialog-form');
  form.replaceChildren();
  const error = h('div', { class: 'form-error', hidden: true });
  const inputs = {};
  form.append(h('h2', null, title));
  for (const f of fields) {
    let input;
    if (f.type === 'textarea') {
      input = h('textarea', { name: f.name, required: f.required, maxlength: f.max || 10000 });
      input.value = f.value || '';
    } else if (f.type === 'select') {
      input = h('select', { name: f.name, required: f.required },
        f.options.map(([v, l]) => h('option', { value: v, selected: String(v) === String(f.value ?? '') }, l)));
    } else {
      input = h('input', { name: f.name, type: f.type || 'text', required: f.required, maxlength: f.max || 300 });
      input.value = f.value || '';
    }
    inputs[f.name] = input;
    form.append(h('div', { class: 'field' }, h('label', null, f.label), input));
  }
  if (extra) form.append(extra);
  form.append(error, h('div', { class: 'dialog-actions' },
    h('button', { type: 'button', class: 'btn', onclick: () => dialog.close() }, 'Cancel'),
    h('button', { type: 'submit', class: 'btn primary', value: 'ok' }, submitLabel)));
  form.onsubmit = async (e) => {
    e.preventDefault();
    const values = {};
    for (const [k, el] of Object.entries(inputs)) values[k] = el.value;
    try {
      await onSubmit(values, form);
      dialog.close();
      await render();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  };
  dialog.showModal();
  const first = form.querySelector('input, textarea, select');
  if (first) first.focus();
}

const PRIORITY_OPTIONS = () => state.meta.priorities.map((p) => [p, p]);

// ---------- AI assistant (suggestions are applied only after a person accepts them) ----------
const aiEnabled = () => Boolean(state.meta && state.meta.ai && state.meta.ai.enabled);
const AI_KIND_PERM = { test_case_draft: 'testcase:write', sprint_summary: 'sprint:write', priority: 'requirement:write' };

/** Button that calls an AI endpoint, shows progress, and re-renders when done. */
function aiButton(label, run) {
  const btn = h('button', { class: 'btn ai' }, `✨ ${label}`);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '✨ Thinking…';
    state.aiBusy = true;
    try {
      const out = await run();
      toast(Array.isArray(out) && out.length === 0 ? 'AI suggested no changes' : 'AI suggestion ready: review it below');
    } catch (err) {
      toast(err.message, true);
    } finally {
      state.aiBusy = false;
      await render();
    }
  });
  return btn;
}

function decide(s, action, payload) {
  return api('POST', `/ai/suggestions/${s.id}/${action}`, payload === undefined ? undefined : { payload });
}

/** Accept / Edit & accept / Reject buttons for one suggestion (only for the role that owns its kind). */
function aiActions(s, editForm) {
  if (!can(AI_KIND_PERM[s.kind])) return h('span', { class: 'muted' }, 'Waiting for review');
  const run = (fn, msg) => async () => {
    try {
      await fn();
      toast(msg);
    } catch (err) {
      toast(err.message, true);
    }
    await render();
  };
  return h('div', { class: 'actions' },
    h('button', { class: 'btn small primary', onclick: run(() => decide(s, 'accept'), 'Accepted') }, 'Accept'),
    editForm ? h('button', { class: 'btn small', onclick: () => editForm(s) }, 'Edit & accept') : null,
    h('button', { class: 'btn small danger', onclick: run(() => decide(s, 'reject'), 'Rejected') }, 'Reject'));
}

const aiNote = () => h('div', { class: 'muted small' },
  'AI suggestion — review it before accepting; nothing changes until you accept.');

const parseStepLines = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
  const [action, ...rest] = line.split('|');
  return { action: action.trim(), expected_result: rest.join('|').trim() };
});

function editDraftForm(s) {
  const stepsInput = h('textarea', { rows: 8 });
  stepsInput.value = s.payload.steps.map((x) => `${x.action} | ${x.expected_result}`).join('\n');
  openForm('Edit AI test case draft', [
    { name: 'title', label: 'Title', required: true, value: s.payload.title },
    { name: 'description', label: 'Description / preconditions', type: 'textarea', value: s.payload.description },
  ], (v) => decide(s, 'accept', { ...v, steps: parseStepLines(stepsInput.value) }),
  { submitLabel: 'Accept', extra: h('div', { class: 'field' }, h('label', null, 'Steps (one per line: action | expected result)'), stepsInput) });
}

function editSummaryForm(s) {
  const risks = h('textarea', { rows: 4 });
  risks.value = (s.payload.risks || []).join('\n');
  openForm('Edit AI sprint summary', [
    { name: 'summary', label: 'Summary', type: 'textarea', required: true, value: s.payload.summary, max: 4000 },
  ], (v) => decide(s, 'accept', { summary: v.summary, risks: risks.value.split('\n').map((x) => x.trim()).filter(Boolean) }),
  { submitLabel: 'Accept', extra: h('div', { class: 'field' }, h('label', null, 'Risks (one per line)'), risks) });
}

function draftCard(s) {
  return h('div', { class: 'card ai-card' },
    h('div', { class: 'page-head' }, h('strong', null, s.payload.title), aiActions(s, editDraftForm)),
    s.payload.description ? h('div', { class: 'muted pre' }, s.payload.description) : null,
    h('ol', null, s.payload.steps.map((x) => h('li', null, x.action, x.expected_result ? h('span', { class: 'muted' }, ` → ${x.expected_result}`) : null))));
}

// ---------- projects sidebar ----------
async function loadProjects() {
  const archived = $('#show-archived').checked ? '?include_archived=1' : '';
  state.projects = await api('GET', `/projects${archived}`);
  renderSidebar();
}

function renderSidebar() {
  const list = $('#project-list');
  const currentId = state.route && state.route.projectId;
  list.replaceChildren(...state.projects.map((p) => h('li', null,
    h('a', {
      href: `#/p/${p.id}/requirements`,
      class: [String(p.id) === String(currentId) ? 'active' : '', p.archived ? 'archived' : ''].join(' '),
    }, p.name, p.archived ? ' (archived)' : ''))));
  if (state.projects.length === 0) list.append(h('li', { class: 'muted' }, 'No projects yet.'));
  document.querySelectorAll('[data-perm]').forEach((el) => { el.hidden = !can(el.dataset.perm); });
}

function projectForm(project) {
  openForm(project ? 'Edit project' : 'New project', [
    { name: 'name', label: 'Name', required: true, value: project && project.name, max: 200 },
    { name: 'description', label: 'Description', type: 'textarea', value: project && project.description },
  ], async (v) => {
    const saved = project
      ? await api('PATCH', `/projects/${project.id}`, v)
      : await api('POST', '/projects', v);
    await loadProjects();
    if (!project) location.hash = `#/p/${saved.id}/epics`;
  });
}

// ---------- routing ----------
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
  if (parts[0] !== 'p' || !parts[1]) return { view: 'home' };
  const r = { projectId: parts[1], view: parts[2] || 'requirements' };
  if (parts[3]) r.itemId = parts[3];
  return r;
}

async function render() {
  state.route = parseRoute();
  renderSidebar();
  const main = $('#main');
  try {
    const node = state.route.view === 'home' ? renderHome() : await renderProject(state.route);
    main.replaceChildren(node);
    markFresh();
  } catch (err) {
    main.replaceChildren(h('div', { class: 'panel' }, h('strong', null, 'Could not load: '), err.message));
  }
}

function renderHome() {
  return h('div', { class: 'panel' },
    h('h1', null, 'Requirement, sprint & test tracking'),
    h('p', { class: 'muted' }, 'Pick a project on the left, or create one as Manager/PM. ',
      'Business Analysts write requirements under epics; QA Analysts design and run tests.'),
    h('ul', null,
      h('li', null, 'A test fails if any step fails; it passes when every step passes.'),
      h('li', null, 'A requirement fails if any linked test fails, is verified when all pass, and waits otherwise.')));
}

async function renderProject(route) {
  const project = await api('GET', `/projects/${route.projectId}`);
  const tabs = [['epics', 'Epics'], ['requirements', 'Requirements'], ['tests', 'Test cases'], ['sprints', 'Sprints']];
  const activeTab = { req: 'requirements', test: 'tests', sprint: 'sprints' }[route.view] || route.view;
  const head = h('div', { class: 'page-head' },
    h('div', null,
      h('h1', null, project.name, project.archived ? ' (archived)' : ''),
      project.description ? h('div', { class: 'muted pre' }, project.description) : null),
    can('project:write') ? h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: () => projectForm(project) }, 'Edit'),
      h('button', {
        class: 'btn',
        onclick: async () => {
          await api('PATCH', `/projects/${project.id}`, { archived: !project.archived });
          toast(project.archived ? 'Project restored' : 'Project archived');
          await loadProjects();
          await render();
        },
      }, project.archived ? 'Unarchive' : 'Archive')) : null);
  const nav = h('nav', { class: 'tabs' }, tabs.map(([key, label]) =>
    h('a', { href: `#/p/${project.id}/${key}`, class: activeTab === key ? 'active' : '' }, label)));

  const views = {
    epics: renderEpics, requirements: renderRequirements, req: renderRequirementDetail,
    tests: renderTests, test: renderTestDetail, sprints: renderSprints, sprint: renderBoard,
  };
  const view = views[route.view] || renderRequirements;
  return h('div', null, head, nav, await view(project, route.itemId));
}

// ---------- epics ----------
function epicForm(project, epic) {
  openForm(epic ? 'Edit epic' : 'New epic', [
    { name: 'title', label: 'Title', required: true, value: epic && epic.title, max: 200 },
    { name: 'priority', label: 'Priority', type: 'select', options: PRIORITY_OPTIONS(), value: epic ? epic.priority : 'medium' },
    { name: 'description', label: 'Description', type: 'textarea', value: epic && epic.description },
  ], (v) => (epic ? api('PATCH', `/epics/${epic.id}`, v) : api('POST', `/projects/${project.id}/epics`, v)));
}

function requirementForm(project, epics, requirement, presetEpicId) {
  const fields = [];
  if (!requirement) {
    fields.push({
      name: 'epic_id', label: 'Epic', type: 'select', required: true,
      options: epics.filter((e) => !e.archived).map((e) => [e.id, e.title]), value: presetEpicId,
    });
  }
  fields.push(
    { name: 'title', label: 'Functional requirement', required: true, value: requirement && requirement.title },
    { name: 'priority', label: 'Priority', type: 'select', options: PRIORITY_OPTIONS(), value: requirement ? requirement.priority : 'medium' },
    { name: 'description', label: 'Description', type: 'textarea', value: requirement && requirement.description },
    { name: 'acceptance_criteria', label: 'Acceptance criteria', type: 'textarea', value: requirement && requirement.acceptance_criteria },
  );
  openForm(requirement ? 'Edit requirement' : 'New requirement', fields, async (v) => {
    const { epic_id: epicId, ...body } = v;
    if (requirement) return api('PATCH', `/requirements/${requirement.id}`, body);
    const created = await api('POST', `/epics/${epicId}/requirements`, body);
    location.hash = `#/p/${project.id}/req/${created.id}`;
    return created;
  });
}

async function renderEpics(project) {
  const epics = await api('GET', `/projects/${project.id}/epics?include_archived=1`);
  const rows = epics.map((e) => h('tr', { class: e.archived ? 'archived' : '' },
    h('td', null, h('strong', null, e.title), e.description ? h('div', { class: 'muted pre' }, e.description) : null),
    h('td', null, prio(e.priority)),
    h('td', null, h('a', { href: `#/p/${project.id}/requirements?epic=${e.id}` }, `${e.requirement_count} requirements`)),
    h('td', null, e.archived ? h('span', { class: 'badge neutral' }, 'archived') : 'active'),
    h('td', null, h('div', { class: 'actions' },
      can('requirement:write') && !e.archived && !project.archived
        ? h('button', { class: 'btn small', onclick: () => requirementForm(project, epics, null, e.id) }, '+ Requirement') : null,
      can('epic:write') ? h('button', { class: 'btn small', onclick: () => epicForm(project, e) }, 'Edit') : null,
      can('epic:write') ? h('button', {
        class: 'btn small',
        onclick: async () => {
          await api('PATCH', `/epics/${e.id}`, { archived: !e.archived });
          toast(e.archived ? 'Epic restored' : 'Epic archived');
          await render();
        },
      }, e.archived ? 'Unarchive' : 'Archive') : null))));
  return h('div', null,
    h('div', { class: 'page-head' }, h('h2', null, 'Epics (sorted by priority)'),
      can('epic:write') && !project.archived ? h('button', { class: 'btn primary', onclick: () => epicForm(project) }, '+ New epic') : null),
    epics.length
      ? h('table', null, h('thead', null, h('tr', null, ['Epic', 'Priority', 'Requirements', 'State', ''].map((t) => h('th', null, t)))), h('tbody', null, rows))
      : h('div', { class: 'panel empty' }, 'No epics yet. A Manager/PM creates the first epic.'));
}

// ---------- requirements ----------
function hashQuery() {
  const q = location.hash.split('?')[1] || '';
  return new URLSearchParams(q);
}

async function renderRequirements(project) {
  const hq = hashQuery();
  const filters = {
    epic_id: hq.get('epic') || '',
    sprint_id: hq.get('sprint') || '',
    status: hq.get('status') || '',
    priority: hq.get('priority') || '',
    q: hq.get('q') || '',
  };
  const params = new URLSearchParams({ project_id: project.id });
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const [requirements, epics, sprints] = await Promise.all([
    api('GET', `/requirements?${params}`),
    api('GET', `/projects/${project.id}/epics`),
    api('GET', `/projects/${project.id}/sprints`),
  ]);

  const setFilter = (key, value) => {
    const next = hashQuery();
    if (value) next.set(key, value); else next.delete(key);
    const qs = next.toString();
    location.hash = `#/p/${project.id}/requirements${qs ? `?${qs}` : ''}`;
  };
  const select = (key, label, options, value) => h('select', { onchange: (e) => setFilter(key, e.target.value) },
    h('option', { value: '' }, label), options.map(([v, l]) => h('option', { value: v, selected: String(v) === value }, l)));
  const search = h('input', { type: 'search', placeholder: 'Search text…', value: filters.q });
  search.addEventListener('change', () => setFilter('q', search.value.trim()));

  const bar = h('div', { class: 'filters' },
    select('epic', 'All epics', epics.map((e) => [e.id, e.title]), filters.epic_id),
    select('sprint', 'Any sprint', [['none', 'Backlog (no sprint)'], ...sprints.map((s) => [s.id, s.name])], filters.sprint_id),
    select('status', 'Any status', state.meta.requirement_statuses.map((s) => [s, s]), filters.status),
    select('priority', 'Any priority', PRIORITY_OPTIONS(), filters.priority),
    search);

  const rows = requirements.map((r) => h('tr', null,
    h('td', null, `REQ-${r.id}`),
    h('td', null, h('a', { href: `#/p/${project.id}/req/${r.id}` }, r.title)),
    h('td', null, r.epic_title),
    h('td', null, prio(r.priority)),
    h('td', null, r.sprint_name || h('span', { class: 'muted' }, 'Backlog')),
    h('td', null, badge(r.status)),
    h('td', null, `${r.tests.passed}/${r.tests.total} passed`, r.tests.failed ? ` · ${r.tests.failed} failed` : '')));

  const prioritySuggestions = aiEnabled()
    ? await api('GET', `/projects/${project.id}/ai/suggestions?kind=priority`)
    : [];
  const priorityPanel = prioritySuggestions.length ? h('div', { class: 'panel ai-panel' },
    h('h3', null, `AI priority suggestions (${prioritySuggestions.length} pending)`), aiNote(),
    h('table', null, h('tbody', null, prioritySuggestions.map((s) => h('tr', null,
      h('td', null, h('a', { href: `#/p/${project.id}/req/${s.requirement_id}` }, `REQ-${s.requirement_id} ${s.requirement_title || ''}`)),
      h('td', null, prio(s.payload.current), ' → ', prio(s.payload.priority)),
      h('td', { class: 'muted' }, s.payload.reason),
      h('td', null, aiActions(s))))))) : null;

  return h('div', null,
    h('div', { class: 'page-head' }, h('h2', null, `Requirements (${requirements.length})`),
      h('div', { class: 'actions' },
        aiEnabled() && can('requirement:write') && !project.archived && requirements.length
          ? aiButton('Suggest priorities', () => api('POST', `/projects/${project.id}/ai/priority-suggestions`,
            filters.epic_id ? { epic_id: Number(filters.epic_id) } : {})) : null,
        can('requirement:write') && !project.archived
          ? h('button', { class: 'btn primary', disabled: epics.length === 0, onclick: () => requirementForm(project, epics, null, filters.epic_id) }, '+ New requirement') : null)),
    priorityPanel,
    bar,
    requirements.length
      ? h('table', null, h('thead', null, h('tr', null, ['ID', 'Requirement', 'Epic', 'Priority', 'Sprint', 'Status', 'Tests'].map((t) => h('th', null, t)))), h('tbody', null, rows))
      : h('div', { class: 'panel empty' }, epics.length ? 'No requirements match.' : 'Create an epic first, then a Business Analyst can add requirements.'));
}

function testCaseForm(project, requirementId, onCreated) {
  const stepsBox = h('div', { class: 'field' }, h('label', null, 'Steps (one per line: action | expected result)'));
  const stepsInput = h('textarea', { placeholder: 'Open login page | Form is visible\nSubmit valid credentials | Dashboard is shown' });
  stepsBox.append(stepsInput);
  openForm('New test case', [
    { name: 'title', label: 'Title', required: true },
    { name: 'description', label: 'Description / preconditions', type: 'textarea' },
  ], async (v) => {
    const steps = stepsInput.value.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
      const [action, ...rest] = line.split('|');
      return { action: action.trim(), expected_result: rest.join('|').trim() };
    });
    const created = await api('POST', `/requirements/${requirementId}/test-cases`, { ...v, steps });
    if (onCreated) onCreated(created);
    return created;
  }, { extra: stepsBox });
}

async function renderRequirementDetail(project, id) {
  const [r, sprints] = await Promise.all([
    api('GET', `/requirements/${id}`),
    api('GET', `/projects/${project.id}/sprints`),
  ]);
  const epics = await api('GET', `/projects/${project.id}/epics`);
  const drafts = aiEnabled()
    ? await api('GET', `/projects/${project.id}/ai/suggestions?kind=test_case_draft&requirement_id=${r.id}`)
    : [];
  const openSprints = sprints.filter((s) => s.state !== 'completed');

  const sprintControl = can('sprint:scope') ? h('div', { class: 'actions' },
    h('select', {
      onchange: async (e) => {
        const value = e.target.value;
        try {
          if (value) await api('POST', `/sprints/${value}/requirements`, { requirement_id: r.id });
          else if (r.sprint_id) await api('DELETE', `/sprints/${r.sprint_id}/requirements/${r.id}`);
          toast('Sprint updated');
        } catch (err) { toast(err.message, true); }
        await render();
      },
    },
    h('option', { value: '' }, 'Backlog (no sprint)'),
    openSprints.map((s) => h('option', { value: s.id, selected: s.id === r.sprint_id }, `${s.name} (${s.state})`)),
    r.sprint_id && !openSprints.some((s) => s.id === r.sprint_id)
      ? h('option', { value: r.sprint_id, selected: true, disabled: true }, `${r.sprint_name} (completed)`) : null))
    : (r.sprint_name || 'Backlog');

  const tests = r.test_cases.map((t) => h('tr', null,
    h('td', null, `TC-${t.id}`),
    h('td', null, h('a', { href: `#/p/${project.id}/test/${t.id}` }, t.title)),
    h('td', null, `${t.stepCount} steps`),
    h('td', null, badge(t.status)),
    h('td', null, fmtDate(t.lastRunAt))));

  return h('div', null,
    h('p', null, h('a', { href: `#/p/${project.id}/requirements` }, '← Requirements')),
    h('div', { class: 'panel' },
      h('div', { class: 'page-head' },
        h('div', null, h('h2', null, `REQ-${r.id} · ${r.title}`), h('div', { class: 'muted' }, `Epic: ${r.epic_title}`)),
        h('div', { class: 'actions' }, badge(r.status),
          can('requirement:write') ? h('button', { class: 'btn', onclick: () => requirementForm(project, epics, r) }, 'Edit') : null)),
      h('dl', { class: 'kv' },
        h('dt', null, 'Priority'), h('dd', null, prio(r.priority)),
        h('dt', null, 'Sprint'), h('dd', null, sprintControl),
        h('dt', null, 'Description'), h('dd', { class: 'pre' }, r.description || '—'),
        h('dt', null, 'Acceptance criteria'), h('dd', { class: 'pre' }, r.acceptance_criteria || '—'),
        h('dt', null, 'Tests'), h('dd', null, `${r.tests.passed} passed · ${r.tests.failed} failed · ${r.tests.notRun} not run`),
        h('dt', null, 'Updated'), h('dd', null, fmtDate(r.updated_at)))),
    h('div', { class: 'page-head' }, h('h2', null, 'Linked test cases'),
      h('div', { class: 'actions' },
        aiEnabled() && can('testcase:write') && !project.archived
          ? aiButton('Draft tests with AI', () => api('POST', `/requirements/${r.id}/ai/test-case-drafts`)) : null,
        can('testcase:write') && !project.archived
          ? h('button', { class: 'btn primary', onclick: () => testCaseForm(project, r.id, (c) => { location.hash = `#/p/${project.id}/test/${c.id}`; }) }, '+ New test case') : null)),
    drafts.length ? h('div', { class: 'panel ai-panel' },
      h('h3', null, `AI test case drafts (${drafts.length} pending)`), aiNote(), drafts.map(draftCard)) : null,
    tests.length
      ? h('table', null, h('thead', null, h('tr', null, ['ID', 'Test case', 'Steps', 'Status', 'Last run'].map((t) => h('th', null, t)))), h('tbody', null, tests))
      : h('div', { class: 'panel empty' }, 'No tests linked yet — status stays "Waiting for Tests".'));
}

// ---------- tests ----------
async function renderTests(project) {
  const tests = await api('GET', `/test-cases?project_id=${project.id}`);
  const rows = tests.map((t) => h('tr', null,
    h('td', null, `TC-${t.id}`),
    h('td', null, h('a', { href: `#/p/${project.id}/test/${t.id}` }, t.title)),
    h('td', null, h('a', { href: `#/p/${project.id}/req/${t.requirement_id}` }, `REQ-${t.requirement_id} ${t.requirement_title}`)),
    h('td', null, `${t.stepCount}`),
    h('td', null, badge(t.status)),
    h('td', null, fmtDate(t.lastRunAt))));
  return h('div', null,
    h('div', { class: 'page-head' }, h('h2', null, `Test cases (${tests.length})`),
      h('span', { class: 'muted' }, 'Create tests from a requirement page.')),
    tests.length
      ? h('table', null, h('thead', null, h('tr', null, ['ID', 'Test case', 'Requirement', 'Steps', 'Status', 'Last run'].map((t) => h('th', null, t)))), h('tbody', null, rows))
      : h('div', { class: 'panel empty' }, 'No test cases yet.'));
}

function runForm(testCase) {
  const rows = testCase.steps.map((s) => {
    const name = `step-${s.id}`;
    const actual = h('input', { type: 'text', placeholder: 'Actual result (optional)', maxlength: 5000 });
    const radios = h('div', { class: 'radio-group' },
      h('label', null, h('input', { type: 'radio', name, value: 'pass' }), ' Pass'),
      h('label', null, h('input', { type: 'radio', name, value: 'fail' }), ' Fail'));
    return {
      step: s, actual, name,
      el: h('div', { class: 'step-row' },
        h('div', { class: 'num' }, s.position),
        h('div', null, h('div', null, s.action), h('div', { class: 'muted' }, `Expected: ${s.expected_result || '—'}`)),
        actual, radios),
    };
  });
  const box = h('div', null, rows.map((r) => r.el),
    h('p', { class: 'muted' }, 'You may stop at a failing step; unrecorded steps keep the test from passing.'));
  openForm(`Run: ${testCase.title}`, [
    { name: 'executed_by', label: 'Executed by', value: localStorage.getItem('executedBy') || '', max: 100 },
    { name: 'notes', label: 'Notes', type: 'textarea' },
  ], async (v, form) => {
    const results = rows.map((r) => {
      const checked = form.querySelector(`input[name="${r.name}"]:checked`);
      return checked ? { step_id: r.step.id, result: checked.value, actual_result: r.actual.value } : null;
    }).filter(Boolean);
    if (results.length === 0) throw new Error('Record a result for at least one step.');
    localStorage.setItem('executedBy', v.executed_by);
    const out = await api('POST', `/test-cases/${testCase.id}/runs`, { ...v, results });
    toast(`Run recorded: ${out.status}`);
  }, { submitLabel: 'Save results', extra: box });
}

function stepForm(testCase, step) {
  openForm(step ? `Edit step ${step.position}` : 'Add step', [
    { name: 'action', label: 'Action', type: 'textarea', required: true, value: step && step.action, max: 5000 },
    { name: 'expected_result', label: 'Expected result', type: 'textarea', value: step && step.expected_result, max: 5000 },
    ...(step ? [] : [{ name: 'position', label: `Position (1–${testCase.steps.length + 1}, empty = last)`, type: 'number' }]),
  ], (v) => {
    if (step) return api('PATCH', `/test-steps/${step.id}`, v);
    const body = { action: v.action, expected_result: v.expected_result };
    if (v.position) body.position = Number(v.position);
    return api('POST', `/test-cases/${testCase.id}/steps`, body);
  });
}

async function requirementOptions(project) {
  const reqs = await api('GET', `/requirements?project_id=${project.id}`);
  return reqs.map((r) => [r.id, `REQ-${r.id} ${r.title}`]);
}

async function renderTestDetail(project, id) {
  const t = await api('GET', `/test-cases/${id}`);
  const editable = can('testcase:write') && !project.archived;

  const move = async (index, delta) => {
    const ids = t.steps.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(index + delta, 0, moved);
    await api('POST', `/test-cases/${t.id}/steps/reorder`, { step_ids: ids });
    await render();
  };

  const steps = t.steps.map((s, i) => h('tr', null,
    h('td', null, s.position),
    h('td', { class: 'pre' }, s.action),
    h('td', { class: 'pre' }, s.expected_result || '—'),
    editable ? h('td', null, h('div', { class: 'actions' },
      h('button', { class: 'btn small', disabled: i === 0, title: 'Move up', onclick: () => move(i, -1) }, '↑'),
      h('button', { class: 'btn small', disabled: i === t.steps.length - 1, title: 'Move down', onclick: () => move(i, 1) }, '↓'),
      h('button', { class: 'btn small', onclick: () => stepForm(t, s) }, 'Edit'),
      h('button', {
        class: 'btn small danger',
        onclick: async () => {
          if (!confirm(`Delete step ${s.position}?`)) return;
          await api('DELETE', `/test-steps/${s.id}`);
          await render();
        },
      }, 'Delete'))) : null));

  const history = t.history.map((run) => h('details', { class: 'history-run' },
    h('summary', null, badge(run.status), h('span', null, fmtDate(run.created_at)),
      h('span', { class: 'muted' }, run.executed_by ? `by ${run.executed_by}` : ''),
      run.complete ? null : h('span', { class: 'badge neutral' }, 'partial')),
    run.notes ? h('p', { class: 'pre' }, run.notes) : null,
    h('table', null, h('tbody', null, run.results.map((x) => h('tr', null,
      h('td', null, x.step_position),
      h('td', null, x.step_action),
      h('td', null, badge(x.result === 'pass' ? 'Passed' : 'Failed')),
      h('td', { class: 'muted' }, x.actual_result || '')))))));

  const actions = h('div', { class: 'actions' }, badge(t.status),
    can('testrun:write') && t.steps.length ? h('button', { class: 'btn primary', onclick: () => runForm(t) }, '▶ Run test') : null,
    editable ? h('button', {
      class: 'btn',
      onclick: async () => {
        const options = await requirementOptions(project);
        openForm('Edit test case', [
          { name: 'title', label: 'Title', required: true, value: t.title },
          { name: 'requirement_id', label: 'Linked requirement', type: 'select', options, value: t.requirement_id },
          { name: 'description', label: 'Description / preconditions', type: 'textarea', value: t.description },
        ], (v) => api('PATCH', `/test-cases/${t.id}`, { ...v, requirement_id: Number(v.requirement_id) }));
      },
    }, 'Edit / relink') : null,
    editable ? h('button', {
      class: 'btn',
      onclick: async () => {
        const options = await requirementOptions(project);
        openForm('Copy test case', [
          { name: 'title', label: 'Title of the copy', value: `${t.title} (copy)`, required: true },
          { name: 'requirement_id', label: 'Link copy to requirement', type: 'select', options, value: t.requirement_id },
        ], async (v) => {
          const copy = await api('POST', `/test-cases/${t.id}/copy`, { title: v.title, requirement_id: Number(v.requirement_id) });
          toast('Test case copied');
          location.hash = `#/p/${project.id}/test/${copy.id}`;
        }, { submitLabel: 'Copy' });
      },
    }, 'Copy') : null,
    editable ? h('button', {
      class: 'btn danger',
      onclick: async () => {
        if (!confirm('Delete this test case and its run history?')) return;
        await api('DELETE', `/test-cases/${t.id}`);
        location.hash = `#/p/${project.id}/req/${t.requirement_id}`;
      },
    }, 'Delete') : null);

  return h('div', null,
    h('p', null, h('a', { href: `#/p/${project.id}/req/${t.requirement_id}` }, `← REQ-${t.requirement_id} ${t.requirement_title}`)),
    h('div', { class: 'panel' },
      h('div', { class: 'page-head' }, h('h2', null, `TC-${t.id} · ${t.title}`), actions),
      t.description ? h('p', { class: 'pre' }, t.description) : null),
    h('div', { class: 'page-head' }, h('h2', null, 'Steps'),
      editable ? h('button', { class: 'btn', onclick: () => stepForm(t) }, '+ Add step') : null),
    t.steps.length
      ? h('table', null, h('thead', null, h('tr', null, ['#', 'Action', 'Expected result', editable ? '' : null].filter((x) => x !== null).map((x) => h('th', null, x)))), h('tbody', null, steps))
      : h('div', { class: 'panel empty' }, 'No steps yet.'),
    h('h3', null, `Run history (${t.history.length})`),
    history.length ? history : h('div', { class: 'panel empty' }, 'Not run yet.'));
}

// ---------- sprints ----------
function sprintForm(project, sprint) {
  openForm(sprint ? 'Edit sprint' : 'New sprint', [
    { name: 'name', label: 'Name', required: true, value: sprint && sprint.name, max: 200 },
    { name: 'state', label: 'State', type: 'select', options: state.meta.sprint_states.map((s) => [s, s]), value: sprint ? sprint.state : 'planned' },
    { name: 'start_date', label: 'Start date', type: 'date', value: sprint ? dateInputValue(sprint.start_date) : '' },
    { name: 'end_date', label: 'End date', type: 'date', value: sprint ? dateInputValue(sprint.end_date) : '' },
    { name: 'goal', label: 'Goal', type: 'textarea', value: sprint && sprint.goal },
  ], (v) => {
    const body = { ...v, start_date: v.start_date || null, end_date: v.end_date || null };
    return sprint ? api('PATCH', `/sprints/${sprint.id}`, body) : api('POST', `/projects/${project.id}/sprints`, body);
  });
}

function summaryBlock(summary) {
  return h('div', { class: 'summary' },
    h('div', null, h('strong', null, summary.total), 'requirements'),
    h('div', null, h('strong', null, summary.Verified), 'verified'),
    h('div', null, h('strong', null, summary.Failed), 'failed'),
    h('div', null, h('strong', null, summary['Waiting for Tests']), 'waiting for tests'));
}

async function renderSprints(project) {
  const sprints = await api('GET', `/projects/${project.id}/sprints`);
  const rows = sprints.map((s) => h('tr', null,
    h('td', null, h('a', { href: `#/p/${project.id}/sprint/${s.id}` }, s.name), s.goal ? h('div', { class: 'muted pre' }, s.goal) : null),
    h('td', null, sprintBadge(s.state)),
    h('td', null, `${fmtDay(s.start_date)} → ${fmtDay(s.end_date)}`),
    h('td', null, `${s.summary.total} req · `, h('span', null, `${s.summary.Verified} verified, ${s.summary.Failed} failed, ${s.summary['Waiting for Tests']} waiting`)),
    h('td', null, can('sprint:write') ? h('button', { class: 'btn small', onclick: () => sprintForm(project, s) }, 'Edit') : null)));
  return h('div', null,
    h('div', { class: 'page-head' }, h('h2', null, 'Sprints'),
      can('sprint:write') && !project.archived ? h('button', { class: 'btn primary', onclick: () => sprintForm(project) }, '+ New sprint') : null),
    sprints.length
      ? h('table', null, h('thead', null, h('tr', null, ['Sprint', 'State', 'Dates', 'Progress', ''].map((t) => h('th', null, t)))), h('tbody', null, rows))
      : h('div', { class: 'panel empty' }, 'No sprints yet.'));
}

async function renderBoard(project, sprintId) {
  const board = await api('GET', `/sprints/${sprintId}/board`);
  const s = board.sprint;
  const editable = can('sprint:scope') && s.state !== 'completed';

  let addControl = null;
  if (editable) {
    const backlog = await api('GET', `/requirements?project_id=${project.id}&sprint_id=none`);
    addControl = h('select', {
      onchange: async (e) => {
        if (!e.target.value) return;
        try {
          await api('POST', `/sprints/${s.id}/requirements`, { requirement_id: Number(e.target.value) });
          toast('Requirement added to sprint');
        } catch (err) { toast(err.message, true); }
        await render();
      },
    }, h('option', { value: '' }, backlog.length ? '+ Add requirement from backlog…' : 'Backlog is empty'),
    backlog.map((r) => h('option', { value: r.id }, `REQ-${r.id} ${r.title}`)));
  }

  const columns = board.columns.map((col) => h('div', { class: 'column' },
    h('h3', null, badge(col.status), h('span', { class: 'muted' }, col.requirements.length)),
    col.requirements.map((r) => h('div', { class: 'card' },
      h('a', { href: `#/p/${project.id}/req/${r.id}` }, `REQ-${r.id} ${r.title}`),
      h('div', { class: 'meta' },
        h('span', null, prio(r.priority), ' ', r.epic_title),
        h('span', null, `${r.tests.passed}/${r.tests.total} tests`)),
      editable ? h('button', {
        class: 'btn small', style: null,
        onclick: async () => {
          await api('DELETE', `/sprints/${s.id}/requirements/${r.id}`);
          toast('Removed from sprint');
          await render();
        },
      }, 'Remove from sprint') : null))));

  const pendingSummaries = aiEnabled()
    ? await api('GET', `/projects/${project.id}/ai/suggestions?kind=sprint_summary&sprint_id=${s.id}`)
    : [];

  return h('div', null,
    h('p', null, h('a', { href: `#/p/${project.id}/sprints` }, '← Sprints')),
    h('div', { class: 'panel' },
      h('div', { class: 'page-head' },
        h('div', null, h('h2', null, s.name, ' '), h('div', { class: 'muted' }, `${fmtDay(s.start_date)} → ${fmtDay(s.end_date)}`),
          s.goal ? h('div', { class: 'pre' }, s.goal) : null),
        h('div', { class: 'actions' }, sprintBadge(s.state),
          aiEnabled() && can('sprint:write') && board.summary.total
            ? aiButton('AI sprint summary', () => api('POST', `/sprints/${s.id}/ai/summary`)) : null,
          can('sprint:write') ? h('button', { class: 'btn', onclick: () => sprintForm(project, s) }, 'Edit / change state') : null)),
      summaryBlock(board.summary),
      s.summary ? h('div', { class: 'sprint-summary' },
        h('h3', null, 'Sprint summary ', h('span', { class: 'muted small' }, `(AI-assisted, accepted ${fmtDate(s.summary_updated_at)})`)),
        h('div', { class: 'pre' }, s.summary)) : null),
    pendingSummaries.map((p) => h('div', { class: 'panel ai-panel' },
      h('div', { class: 'page-head' }, h('h3', null, 'AI sprint summary (pending)'), aiActions(p, editSummaryForm)),
      aiNote(),
      h('p', { class: 'pre' }, p.payload.summary),
      p.payload.risks && p.payload.risks.length
        ? h('div', null, h('strong', null, 'Risks'), h('ul', null, p.payload.risks.map((x) => h('li', null, x)))) : null)),
    addControl ? h('div', { class: 'filters' }, addControl) : null,
    h('div', { class: 'board' }, columns));
}

// ---------- live refresh ----------
function markFresh() {
  const live = $('#live');
  live.classList.remove('stale');
  live.title = `Last refreshed ${new Date().toLocaleTimeString()}`;
}

function userIsBusy() {
  if (state.aiBusy || $('#dialog').open) return true;
  const a = document.activeElement;
  return Boolean(a && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName));
}

async function poll() {
  if (document.hidden || !state.route || !state.route.projectId) return;
  try {
    const { version } = await api('GET', `/projects/${state.route.projectId}/version`);
    if (state.version && version !== state.version && !userIsBusy()) {
      state.version = version;
      await render();
      return;
    }
    if (!userIsBusy()) state.version = version;
    markFresh();
  } catch {
    $('#live').classList.add('stale');
  }
}

// ---------- boot ----------
async function boot() {
  const roleSelect = $('#role');
  roleSelect.value = state.role;
  roleSelect.addEventListener('change', async () => {
    state.role = roleSelect.value;
    localStorage.setItem('role', state.role);
    await render();
  });
  $('#show-archived').addEventListener('change', loadProjects);
  $('#new-project').addEventListener('click', () => projectForm());
  window.addEventListener('hashchange', () => { state.version = null; render(); });

  try {
    state.meta = await api('GET', '/meta');
  } catch (err) {
    $('#main').replaceChildren(h('div', { class: 'panel' }, `Cannot reach the API: ${err.message}`));
    return;
  }
  try {
    await loadProjects();
  } catch (err) {
    const banner = $('#banner');
    banner.textContent = err.status === 503
      ? 'Database not available. On VibeHub, link a PostgreSQL component to this service so DATABASE_URL is injected, then redeploy.'
      : `Could not load projects: ${err.message}`;
    banner.hidden = false;
  }
  await render();
  setInterval(poll, 5000);
}

boot();

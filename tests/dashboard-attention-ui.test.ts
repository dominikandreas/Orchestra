import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

const baseState = (over: Record<string, any> = {}) => ({
  projects: [
    { id: 'p1', name: 'Alpha', updated: '2026-01-02T00:00:00Z' },
    { id: 'p2', name: 'Beta', updated: '2026-01-01T00:00:00Z' }
  ],
  repos: [
    { id: 'r1', projectId: 'p1', name: 'alpha-repo', status: 'ready' },
    { id: 'r2', projectId: 'p2', name: 'beta-repo', status: 'ready' }
  ],
  changes: [],
  jobs: [],
  workflows: [],
  workspaceSessions: [],
  connections: [],
  deployments: [],
  externalDeployments: [],
  previews: [],
  resources: [],
  agents: [],
  mcpServers: [],
  adminPendingCount: 0,
  admin: { actions: [], plugins: [] },
  ...over
});

const ctxValue = (over: Record<string, any> = {}): any => ({
  me: { id: 'u1', name: 'Owner', role: 'owner' },
  state: baseState(),
  catalog: [],
  refresh: async () => {},
  project: 'all',
  setProject: () => {},
  go: () => {},
  notify: () => {},
  modal: () => {},
  close: () => {},
  run: async (fn: () => Promise<any>) => (await fn(), true),
  isAdmin: true,
  canEdit: true,
  theme: 'dark',
  setTheme: () => {},
  ...over
});

const jobs = [
  { id: 'j-run', projectId: 'p1', status: 'running', title: 'Run P1', created: '2026-01-01T00:00:00Z' },
  { id: 'j-queue', projectId: 'p2', status: 'queued', title: 'Queue P2', created: '2026-01-01T00:00:01Z' },
  { id: 'j-fail', projectId: 'p1', status: 'failed', title: 'Fail P1', created: '2026-01-01T00:00:02Z' },
  { id: 'j-block', projectId: 'p2', status: 'blocked', title: 'Block P2', created: '2026-01-01T00:00:03Z' },
  { id: 'j-appr', projectId: 'p2', status: 'awaiting_approval', title: 'Approve P2', created: '2026-01-01T00:00:04Z' },
  { id: 'j-arch-run', projectId: 'p1', status: 'running', archived: true, title: 'Archived running', created: '2026-01-01T00:00:05Z' },
  { id: 'j-arch-fail', projectId: 'p1', status: 'failed', archived: true, title: 'Archived failed', created: '2026-01-01T00:00:06Z' },
  { id: 'j-done', projectId: 'p1', status: 'completed', title: 'Done P1', created: '2026-01-01T00:00:07Z' }
];

async function mount(node: () => React.ReactElement, fetchImpl?: (url: string) => any) {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const data = fetchImpl?.(url);
    return new Response(JSON.stringify(data ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  clearApiCache();
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  await act(async () => root.render(node()));
  return {
    host,
    render: (n: React.ReactElement) => act(async () => root.render(n)),
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = origFetch;
      env.close();
    }
  };
}

const pipelineChanges = () => [
  { id: 'c-paused', projectId: 'p1', repoId: 'r1', title: 'Paused change', status: 'open', source: 'feat/a', pipeline: { status: 'paused', stage: 'implement', reason: 'Task blocked: job-9' }, updated: '2026-12-08T09:00:00Z' },
  { id: 'c-blocked', projectId: 'p1', repoId: 'r1', title: 'Blocked change', status: 'open', pipeline: { status: 'blocked', stage: 'test' }, updated: '2026-12-08T08:00:00Z' },
  { id: 'c-conflict', projectId: 'p1', repoId: 'r1', title: 'Conflict change', status: 'open', conflict: true, pipeline: { status: 'paused', stage: 'review', reason: 'Needs human' }, updated: '2026-12-08T07:00:00Z' },
  { id: 'c-running', projectId: 'p1', repoId: 'r1', title: 'Healthy running', status: 'open', updated: '2026-12-08T06:00:00Z' },
  { id: 'c-closed', projectId: 'p1', repoId: 'r1', title: 'Closed with stale pipeline', status: 'closed', pipeline: { status: 'paused', stage: 'design' }, updated: '2026-12-08T05:00:00Z' },
  { id: 'c-other', projectId: 'p2', repoId: 'r2', title: 'Other project paused', status: 'open', pipeline: { status: 'paused', stage: 'design', reason: 'Beta only' }, updated: '2026-12-08T04:00:00Z' },
  { id: 'c-alert', projectId: 'p1', repoId: 'r1', title: 'Review requested', status: 'open', reviewStatus: 'changes_requested', updated: '2026-12-08T03:00:00Z' }
];

test('shared job filters: counts equal Sessions rows for each filter, archived excluded, project scoped', async () => {
  const { countJobsByFilter, jobMatchesFilter, jobsInScope } = await import('../src/web/lib.js');
  const all = countJobsByFilter(jobs, 'all');
  assert.deepEqual(all, { ongoing: 2, attention: 3 });
  assert.deepEqual(countJobsByFilter(jobs, 'p1'), { ongoing: 1, attention: 1 });
  assert.deepEqual(countJobsByFilter(jobs, 'p2'), { ongoing: 1, attention: 2 });
  // Blocked-only: no active jobs at all but attention remains.
  assert.deepEqual(countJobsByFilter([jobs[3]], 'all'), { ongoing: 0, attention: 1 });
  // Archived-only: nothing counted.
  assert.deepEqual(countJobsByFilter([jobs[5], jobs[6]], 'all'), { ongoing: 0, attention: 0 });
  assert.equal(jobsInScope(jobs, 'p1').every((j) => j.projectId === 'p1'), true);
  assert.equal(jobMatchesFilter(jobs[5], 'ongoing'), false);
});

test('JobCountTags renders separate accessible Active / Needs attention buttons and navigates to matching filters', async () => {
  const { JobCountTags } = await import('../src/web/job-counts.js');
  const nav: string[] = [];
  const t = await mount(() =>
    React.createElement(JobCountTags, { jobs, project: 'all', onNavigate: (f: string) => nav.push(f) } as any)
  );
  try {
    const active = t.host.querySelector('[data-testid="topbar-active-jobs"]') as HTMLButtonElement;
    const attn = t.host.querySelector('[data-testid="topbar-attention-jobs"]') as HTMLButtonElement;
    assert.equal(active.textContent!.trim(), '2 active');
    assert.equal(attn.textContent!.trim(), '3 needs attention');
    assert.equal(active.getAttribute('aria-label'), '2 active task runs');
    assert.equal(attn.getAttribute('aria-label'), '3 task runs needing attention');
    await act(async () => active.click());
    await act(async () => attn.click());
    assert.deepEqual(nav, ['ongoing', 'attention']);

    // Project scope + blocked-only: only the attention tag renders and it counts only that project.
    await t.render(React.createElement(JobCountTags, { jobs: [jobs[3], jobs[2]], project: 'p2', onNavigate: () => {} } as any));
    assert.equal(t.host.querySelector('[data-testid="topbar-active-jobs"]'), null);
    assert.equal(t.host.querySelector('[data-testid="topbar-attention-jobs"]')!.textContent!.trim(), '1 needs attention');
    // Nothing to show -> nothing rendered.
    await t.render(React.createElement(JobCountTags, { jobs: [jobs[5], jobs[7]], project: 'all', onNavigate: () => {} } as any));
    assert.equal(t.host.querySelectorAll('button').length, 0);
  } finally {
    await t.cleanup();
  }
});

test('SessionsPage: each count matches its filter rows, follows navigation changes and project scope', async () => {
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SessionsPage } = await import('../src/web/pages/sessions-page.js');
  const tree = (project: string, filter: string | undefined, navKey: unknown) =>
    React.createElement(
      WorkspaceContext.Provider,
      { value: ctxValue({ project, state: baseState({ jobs }) }) },
      React.createElement(SessionsPage, { initialFilter: filter, navKey, onNewSession: () => {} } as any)
    );
  const t = await mount(() => tree('all', 'attention', {}));
  try {
    const titles = () => [...t.host.querySelectorAll('.list-divide > *')].map((r) => r.textContent || '');
    assert.equal(titles().length, 3);
    assert.ok(titles().every((x) => !/Archived|Done P1|Run P1|Queue P2/.test(x)));
    const seg = (label: string) => [...t.host.querySelectorAll('[role="radio"]')].find((b) => b.textContent!.startsWith(label)) as HTMLButtonElement;
    assert.equal(seg('Attention').textContent, 'Attention (3)');
    assert.equal(seg('Ongoing').textContent, 'Ongoing (2)');
    // Dashboard tag number == filtered row count for the same filter.
    await act(async () => seg('Ongoing').click());
    assert.equal(titles().length, 2);

    // Dashboard navigates to attention again while already on Sessions (same filter string, new navKey).
    await t.render(tree('all', 'attention', {}));
    assert.equal(seg('Attention').getAttribute('aria-checked'), 'true');
    assert.equal(titles().length, 3);
    // ...and to ongoing.
    await t.render(tree('all', 'ongoing', {}));
    assert.equal(seg('Ongoing').getAttribute('aria-checked'), 'true');

    // Project scope is shared with the topbar counts.
    await t.render(tree('p1', 'attention', {}));
    assert.equal(titles().length, 1);
    assert.match(titles()[0], /Fail P1/);
    assert.equal(seg('Attention').textContent, 'Attention (1)');
  } finally {
    await t.cleanup();
  }
});

test('HomePage Needs attention lists paused/blocked pipelines once per change with status, stage, reason and change link', async () => {
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { HomePage } = await import('../src/web/pages/home-page.js');
  const visited: any[] = [];
  const t = await mount(() =>
    React.createElement(
      WorkspaceContext.Provider,
      { value: ctxValue({ go: (...a: any[]) => visited.push(a), state: baseState({ changes: pipelineChanges(), jobs: [jobs[2]] }) }) },
      React.createElement(HomePage, { onOpenChat: () => {}, onOpenProject: () => {} } as any)
    )
  );
  try {
    const rows = [...t.host.querySelectorAll('.home-attention-row')];
    const text = (title: string) => rows.filter((r) => r.textContent!.includes(title));
    const paused = text('Paused change');
    assert.equal(paused.length, 1);
    assert.match(paused[0].textContent!, /Pipeline paused/);
    assert.match(paused[0].textContent!, /stage implement/);
    assert.match(paused[0].textContent!, /Task blocked: job-9/);
    const blocked = text('Blocked change');
    assert.equal(blocked.length, 1);
    assert.match(blocked[0].textContent!, /Pipeline blocked/);
    assert.match(blocked[0].textContent!, /stage test/);
    // Conflicts keep their badge and appear only once, with pipeline detail appended.
    const conflict = text('Conflict change');
    assert.equal(conflict.length, 1);
    assert.match(conflict[0].textContent!, /Conflict/);
    assert.match(conflict[0].textContent!, /Needs human/);
    // Other alerts and failed jobs are preserved; healthy / closed changes are not listed.
    assert.equal(text('Review requested').length, 1);
    assert.equal(text('Fail P1').length, 1);
    assert.equal(text('Healthy running').length, 0);
    assert.equal(text('Closed with stale pipeline').length, 0);
    assert.equal(rows.filter((r) => r.textContent!.includes('Paused change') || r.textContent!.includes('Blocked change')).length, 2);

    await act(async () => (paused[0] as HTMLButtonElement).click());
    assert.deepEqual(visited.at(-1), ['changes', 'c-paused']);
  } finally {
    await t.cleanup();
  }
});

test('HomePage clears the pipeline item when the pipeline resumes or the change closes', async () => {
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { HomePage } = await import('../src/web/pages/home-page.js');
  const build = (changes: any[]) =>
    React.createElement(
      WorkspaceContext.Provider,
      { value: ctxValue({ state: baseState({ changes }) }) },
      React.createElement(HomePage, { onOpenChat: () => {}, onOpenProject: () => {} } as any)
    );
  const paused = { id: 'c1', projectId: 'p1', repoId: 'r1', title: 'Pausable', status: 'open', pipeline: { status: 'paused', stage: 'design' } };
  const t = await mount(() => build([paused]));
  try {
    assert.match(t.host.querySelector('.home-attention')?.textContent || '', /Pausable/);
    const { pipeline: _p, ...resumed } = paused as any;
    await t.render(build([resumed]));
    assert.equal(t.host.querySelector('.home-attention'), null);
    await t.render(build([paused]));
    assert.match(t.host.querySelector('.home-attention')?.textContent || '', /Pausable/);
    await t.render(build([{ ...paused, status: 'closed' }]));
    assert.equal(t.host.querySelector('.home-attention'), null);
  } finally {
    await t.cleanup();
  }
});

test('ProjectWorkspace overview Needs attention shows only this project\'s paused/blocked pipelines', async () => {
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');
  const visited: any[] = [];
  const t = await mount(
    () =>
      React.createElement(
        WorkspaceContext.Provider,
        { value: ctxValue({ project: 'p1', go: (...a: any[]) => visited.push(a), state: baseState({ changes: pipelineChanges(), jobs }) }) },
        React.createElement(ProjectWorkspace, { onConfigureRepo: () => {}, onOpenWorkspace: () => {} } as any)
      ),
    (url) => {
      if (url === '/api/workspace/projects/p1') return { project: { id: 'p1', name: 'Alpha' }, scopes: [], sessions: [], agents: [] };
      if (url.endsWith('/memory')) return [];
      return {};
    }
  );
  try {
    const panel = t.host.querySelector('.pw-attention-panel');
    assert.ok(panel, 'attention panel renders');
    const rows = [...panel!.querySelectorAll('.pw-attention-row')];
    const find = (s: string) => rows.filter((r) => r.textContent!.includes(s));
    assert.equal(find('Paused change').length, 1);
    assert.match(find('Paused change')[0].textContent!, /Pipeline paused.*stage implement.*Task blocked: job-9/s);
    assert.match(find('Blocked change')[0].textContent!, /Pipeline blocked.*stage test/s);
    assert.equal(find('Conflict change').length, 1);
    assert.match(find('Conflict change')[0].textContent!, /Conflict/);
    assert.equal(find('Review requested').length, 1);
    assert.equal(find('Other project paused').length, 0);
    assert.equal(find('Closed with stale pipeline').length, 0);
    assert.equal(find('Healthy running').length, 0);
    await act(async () => (find('Blocked change')[0] as HTMLButtonElement).click());
    assert.deepEqual(visited.at(-1), ['changes', 'c-blocked']);
  } finally {
    await t.cleanup();
  }
});

test('describeChangeAttention: pipeline-only, precedence and non-open changes', async () => {
  const { describeChangeAttention, isChangeNeedingAttention } = await import('../src/web/activity.js');
  assert.equal(describeChangeAttention({ status: 'open' }), null);
  assert.equal(describeChangeAttention({ status: 'open', pipeline: { status: 'running' } }), null);
  assert.equal(describeChangeAttention({ status: 'closed', pipeline: { status: 'paused' } }), null);
  assert.equal(isChangeNeedingAttention({ status: 'open', pipeline: { status: 'blocked' } }), true);
  const d = describeChangeAttention({ status: 'open', pipeline: { status: 'paused', stage: 'review', reason: 'why' } })!;
  assert.equal(d.badge, 'Pipeline paused');
  assert.equal(d.tone, 'warn');
  assert.equal(d.detail, 'Pipeline paused \u00b7 stage review \u00b7 why');
  assert.equal(describeChangeAttention({ status: 'open', pipeline: { status: 'blocked' } })!.tone, 'bad');
  assert.equal(describeChangeAttention({ status: 'open', conflict: true, pipeline: { status: 'blocked' } })!.badge, 'Conflict');
});

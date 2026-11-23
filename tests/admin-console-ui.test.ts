import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

function setupDom(url = 'http://localhost') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    File: dom.window.File,
    FileReader: dom.window.FileReader,
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  if (!dom.window.HTMLElement.prototype.scrollTo) {
    dom.window.HTMLElement.prototype.scrollTo = () => {};
  }
  return dom;
}

function setControlValue(dom: JSDOM, el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, val: string) {
  const proto =
    el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : el instanceof dom.window.HTMLSelectElement
        ? dom.window.HTMLSelectElement.prototype
        : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, val);
  el.dispatchEvent(new dom.window.Event(el instanceof dom.window.HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'admin-1', name: 'Admin', role: 'owner' },
    state: {
      projects: [{ id: 'proj-1', name: 'Alpha Project' }],
      repos: [],
      jobs: [],
      changes: [],
      connections: [{ id: 'conn-1', name: 'Anthropic', provider: 'anthropic', status: 'connected', ownerId: 'admin-1', shared: true, models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true }] }],
      agents: [],
      resources: [],
      admin: { actions: [], plugins: [] }
    },
    catalog: [],
    refresh: async () => {},
    project: 'all',
    setProject: () => {},
    go: () => {},
    notify: () => {},
    modal: () => {},
    close: () => {},
    run: async (fn: () => Promise<any>) => { await fn(); return true; },
    isAdmin: true,
    canEdit: true,
    theme: 'dark',
    setTheme: () => {},
    ...overrides
  };
}

test('ChatWorkspace renders global __global__ scope, inline & dock admin approvals, linkedJobs, and deploy restart banner', async () => {
  const dom = setupDom('http://localhost/chat/sess-1?project=__global__');
  const { createRoot } = await import('react-dom/client');
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  const sha = 'f1234567890abcdef1234567890abcdef1234567';
  const calls: Array<{ path: string; method: string; data?: any }> = [];

  const deployAction: any = {
    id: 'act-deploy-1',
    workspaceSessionId: 'sess-1',
    workspaceTurnId: 'turn-1',
    projectId: '__global__',
    kind: 'deploy',
    status: 'awaiting_approval',
    approvalMode: 'manual',
    reason: 'Deploy verified build with inline chat approvals',
    created: '2026-11-22T14:00:00.000Z',
    action: { kind: 'deploy', deploymentId: 'rel-1', sha },
    releaseSummary: { id: 'rel-1', sha, status: 'ready', health: 'passed', verifiedAt: '2026-11-22T13:59:00.000Z' },
  };
  const standaloneHostAction: any = {
    id: 'act-host-1',
    workspaceSessionId: 'sess-1',
    projectId: '__global__',
    kind: 'host',
    status: 'awaiting_approval',
    approvalMode: 'manual',
    reason: 'Inspect systemd unit status',
    created: '2026-11-22T14:01:00.000Z',
    action: { kind: 'host', command: 'systemctl status orchestra', cwd: '/srv/orchestra', timeout: 30 },
  };
  let sessionActions = [deployAction, standaloneHostAction];

  const api = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/workspace/projects/__global__') {
      return {
        project: { id: '__global__', name: 'Global Admin Workspace' },
        scopes: [],
        sessions: [{ id: 'sess-1', projectId: '__global__', title: 'Global Ops', agentName: 'Orchestra', mode: 'host', permissionMode: 'manual', status: 'idle', connectionId: 'conn-1', model: 'fixture', created: '2026-11-22T13:59:00.000Z' }],
        agents: [{ id: 'default', name: 'Orchestra', description: 'Coordinator' }],
        skills: [{ id: 'skill-1', name: 'deploy-check', description: 'Verify health', kind: 'skill', content: 'RUN HEALTH CHECK', active: true }],
        sandbox: { available: false, reason: 'Unavailable in global scope' },
        actions: sessionActions
      };
    }
    if (path.includes('/connections/') && path.endsWith('/models')) {
      return { models: [{ id: 'fixture', name: 'Fixture', reasoning: false }] };
    }
    if (path.endsWith('/connections')) {
      return [{ id: 'conn-1', name: 'Fixture' }];
    }
    if (path.includes('/sessions/sess-1?')) {
      return {
        session: { id: 'sess-1', projectId: '__global__', title: 'Global Ops', agentName: 'Orchestra', mode: 'host', permissionMode: 'manual', status: 'idle', connectionId: 'conn-1', model: 'fixture' },
        turns: [{ id: 'turn-1', sessionId: 'sess-1', message: 'Please prepare deployment', status: 'completed', created: '2026-11-22T14:00:00.000Z' }],
        events: [
          { seq: 1, type: 'user', data: { turnId: 'turn-1', text: 'Please prepare deployment' }, created: '2026-11-22T14:00:00.000Z' },
          { seq: 2, type: 'result', data: { turnId: 'turn-1', agentName: 'Orchestra', text: 'I prepared the release. Approve below to deploy.' }, created: '2026-11-22T14:00:05.000Z' },
          { seq: 3, type: 'compaction', data: { reason: 'manual', summary: 'Compacted earlier history', tokensBefore: 5200 }, created: '2026-11-22T14:02:00.000Z' }
        ],
        next: 3,
        hasMore: false,
        approvals: [],
        actions: sessionActions,
        linkedJobs: {
          jobs: [{ id: 'job-1', title: 'Build job', kind: 'test', status: 'completed' }],
          pipelines: [{ id: 'pipe-1', changeId: 'chg-1', status: 'running', stage: 'review' }],
          releases: [{ id: 'rel-1', sha, status: 'ready' }]
        },
        tokens: { total: 5400, input: 4200, output: 1200, contextWindow: 64000 },
        compactions: [{ id: 'cmp-1', summary: 'Compacted earlier history', tokensBefore: 5200, timestamp: '2026-11-22T14:02:00.000Z' }]
      };
    }
    if (path === '/workspace/actions/act-deploy-1/decision' && method === 'POST') {
      sessionActions = sessionActions.map((a) => (a.id === 'act-deploy-1' ? { ...a, status: 'completed' } : a));
      return { id: 'act-deploy-1', status: 'completed' };
    }
    if (path === '/workspace/actions/act-deploy-1/log') {
      return { id: 'act-deploy-1', log: 'activating release...' };
    }
    return {};
  };

  const opened: string[] = [];
  try {
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'proj-1', name: 'Alpha Project' }],
          repos: [],
          connections: [{ id: 'conn-1', name: 'Fixture', status: 'connected', models: [{ id: 'fixture', name: 'Fixture', contextWindow: 64000 }] }],
          resources: [{ id: 'skill-1', name: 'deploy-check', description: 'Verify health', kind: 'skill', content: 'RUN HEALTH CHECK', active: true }],
          projectId: '__global__',
          sessionId: 'sess-1',
          canEdit: true,
          isAdmin: true,
          onProject: (p: string) => opened.push('project:' + p),
          onSession: (s: string) => opened.push('session:' + s),
          onOpenJob: (id: string) => opened.push('job:' + id),
          onOpenChange: (id: string) => opened.push('change:' + id),
          onOpenApprovals: () => opened.push('approvals')
        })
      );
    });

    // __global__ project option present
    const projSel = host.querySelector('select[aria-label="Chat project"]') as HTMLSelectElement;
    assert.ok([...projSel.options].some((o) => o.value === '__global__' && /Global Admin/.test(o.textContent || '')));

    // Inline action card + standalone action card + PendingApprovalsDock
    const dock = host.querySelector('[aria-label="Pending admin approvals"]');
    assert.ok(dock, 'Expected PendingApprovalsDock above composer');
    assert.match(dock.textContent!, /Deploy verified build/);
    assert.match(dock.textContent!, /Inspect systemd unit status/);

    // Compaction divider rendered
    assert.ok(host.querySelector('[aria-label="Context compacted"]'), 'Expected compaction divider');

    // Linked background work bar clickable pills
    const linkedBar = host.querySelector('[aria-label="Linked background work"]');
    assert.ok(linkedBar, 'Expected linkedJobs bar');
    const jobPill = [...linkedBar.querySelectorAll('button')].find((b) => b.textContent?.includes('Build job')) as HTMLButtonElement;
    assert.ok(jobPill);
    await act(async () => { jobPill.click(); });
    assert.ok(opened.includes('job:job-1'));

    // Unscoped host Commands toggle enables when File edits is ON even without scopeId
    const permPills = [...host.querySelectorAll('label.ws-perm-pill')];
    const editsCheckbox = permPills.find((l) => l.textContent?.includes('File edits'))?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const cmdCheckbox = permPills.find((l) => l.textContent?.includes('Commands'))?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.ok(editsCheckbox && cmdCheckbox);
    assert.equal(cmdCheckbox.disabled, true);
    await act(async () => { editsCheckbox.click(); });
    assert.equal(cmdCheckbox.disabled, false, 'Admin unscoped host Commands must enable when Edits is ON');
    await act(async () => { editsCheckbox.click(); });
    assert.equal(cmdCheckbox.disabled, true);

    // Approve & Deploy triggers /workspace/actions/:id/decision & restart notice banner
    const approveBtn = [...dock.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve & Deploy')) as HTMLButtonElement;
    assert.ok(approveBtn);
    await act(async () => { approveBtn.click(); });
    assert.ok(calls.some((c) => c.path === '/workspace/actions/act-deploy-1/decision' && c.data?.decision === 'approve'));
    assert.match(host.textContent!, /Deployment approved.*restarting Orchestra/i);

    // Dismiss restart banner cleanly cancels watcher
    const dismissRestart = host.querySelector('button[aria-label="Dismiss restart notice"]') as HTMLButtonElement;
    assert.ok(dismissRestart);
    await act(async () => { dismissRestart.click(); });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('ChatWorkspace supports running turn inline approvals, sidebar fork/subagent trees & delete, skills autocomplete, empty-text attachment send, turn actions & compact modal', async () => {
  const dom = setupDom('http://localhost/chat/root-sess?project=proj-1');
  const { createRoot } = await import('react-dom/client');
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const calls: Array<{ path: string; method: string; data?: any }> = [];

  const todayIso = new Date().toISOString();
  let sessionRunning = true;
  const baseSessions = [
    { id: 'root-sess', projectId: 'proj-1', title: 'Main Branch', agentName: 'Orchestra', mode: 'host', permissionMode: 'manual', status: 'running', connectionId: 'conn-1', model: 'fixture', created: todayIso, lastActivity: todayIso },
    { id: 'fork-sess', projectId: 'proj-1', forkedFromSessionId: 'root-sess', title: 'Alt Fork', agentName: 'Orchestra', mode: 'host', permissionMode: 'manual', status: 'idle', connectionId: 'conn-1', model: 'fixture', created: todayIso, lastActivity: todayIso },
    { id: 'child-sess', projectId: 'proj-1', parentSessionId: 'root-sess', title: 'Child Worker', agentName: 'Ada', mode: 'host', permissionMode: 'manual', status: 'idle', connectionId: 'conn-1', model: 'fixture', created: todayIso, lastActivity: todayIso }
  ];
  const currentRootSession = () => ({ ...baseSessions[0], status: sessionRunning ? 'running' : 'idle' });

  const api = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path === '/workspace/projects/proj-1') {
      return {
        project: { id: 'proj-1', name: 'Alpha Project' },
        scopes: [],
        sessions: [currentRootSession(), ...baseSessions.slice(1)],
        agents: [{ id: 'default', name: 'Orchestra' }],
        skills: [{ id: 'sk-deploy', name: 'deploy-checklist', description: 'Deployment checklist', kind: 'skill', content: 'CHECKLIST_BODY', active: true }],
        sandbox: { available: false, reason: 'No docker' },
        actions: []
      };
    }
    if (path.includes('/connections/') && path.endsWith('/models')) {
      return { models: [{ id: 'fixture', name: 'Fixture', reasoning: false }] };
    }
    if (path.endsWith('/connections')) return [{ id: 'conn-1', name: 'Fixture' }];
    if (path.includes('/sessions/root-sess?')) {
      return {
        session: currentRootSession(),
        turns: [
          { id: 't-done', sessionId: 'root-sess', message: 'First turn', status: 'completed', attachments: [{ name: 'spec.txt', size: 12 }], created: todayIso },
          { id: 't-run', sessionId: 'root-sess', message: 'Deploy live', status: sessionRunning ? 'running' : 'completed', created: todayIso }
        ],
        events: [
          { seq: 1, type: 'user', data: { turnId: 't-done', text: 'First turn', attachments: [{ name: 'spec.txt', size: 12 }] }, created: todayIso },
          { seq: 2, type: 'result', data: { turnId: 't-done', agentName: 'Orchestra', text: 'First result' }, created: todayIso },
          { seq: 3, type: 'user', data: { turnId: 't-run', text: 'Deploy live' }, created: todayIso },
          { seq: 4, type: 'text', data: { turnId: 't-run', agentName: 'Orchestra', text: 'Submitting approval now...' }, created: todayIso }
        ],
        next: 4,
        hasMore: false,
        approvals: [],
        actions: [
          {
            id: 'act-run-1',
            workspaceSessionId: 'root-sess',
            workspaceTurnId: 't-run',
            kind: 'host',
            status: 'awaiting_approval',
            reason: 'Live running host approval',
            action: { kind: 'host', command: 'echo live', cwd: '/tmp' },
            created: todayIso
          }
        ],
        tokens: { total: 2400, input: 2000, output: 400, contextWindow: 64000 },
        compactions: []
      };
    }
    if (path === '/workspace/sessions/root-sess/fork') return { id: 'fork-new', title: data?.title || 'Fork' };
    if (path === '/workspace/sessions/root-sess/compact') return { ok: true };
    if (path === '/workspace/sessions/fork-sess' && method === 'DELETE') return { ok: true };
    return {};
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'proj-1', name: 'Alpha Project' }],
          repos: [],
          connections: [{ id: 'conn-1', name: 'Fixture', status: 'connected', models: [{ id: 'fixture', name: 'Fixture', contextWindow: 64000 }] }],
          resources: [{ id: 'sk-deploy', name: 'deploy-checklist', description: 'Deployment checklist', kind: 'skill', content: 'CHECKLIST_BODY', active: true }],
          projectId: 'proj-1',
          sessionId: 'root-sess',
          canEdit: true,
          isAdmin: true,
          onProject: () => {},
          onSession: () => {}
        })
      );
    });

    // Live running turn immediately renders linked approval card
    assert.match(host.textContent!, /Live running host approval/);

    // Sidebar renders child subagent AND forked branch with GitFork badge inside date-grouped tree
    const tree = host.querySelector('nav[aria-label="Session tree"]')!;
    assert.match(tree.textContent!, /Alt Fork/);
    assert.match(tree.textContent!, /Child Worker/);
    assert.ok(tree.querySelector('[title="Forked branch"]'), 'Expected GitFork badge in sidebar');

    // User attachment filename rendered on turn
    assert.match(host.textContent!, /spec\.txt/);
    assert.equal(host.querySelector('button[aria-label="Edit turn"]'), null, 'Edit turn must stay hidden while running');
    assert.equal((host.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement).disabled, true);

    // Transition mock session/turn to idle/completed and wait for poll refresh
    sessionRunning = false;
    await act(async () => { await new Promise((r) => setTimeout(r, 760)); });
    assert.equal((host.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement).disabled, false);

    // Turn actions: Edit, Fork from here, header Fork
    const forkTurnBtn = host.querySelector('button[aria-label="Fork from here"]') as HTMLButtonElement;
    assert.ok(forkTurnBtn);
    await act(async () => { forkTurnBtn.click(); });
    assert.ok(calls.some((c) => c.path === '/workspace/sessions/root-sess/fork' && c.data?.upToTurnId === 't-done'));

    const editBtn = host.querySelector('button[aria-label="Edit turn"]') as HTMLButtonElement;
    assert.ok(editBtn);
    await act(async () => { editBtn.click(); });
    const editArea = host.querySelector('textarea[aria-label="Edit turn message"]') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, editArea, 'Updated turn text'); });
    const saveEditBtn = [...host.querySelectorAll('.ws-turn-edit-actions button')].find((b) => b.textContent?.includes('Save')) as HTMLButtonElement;
    await act(async () => { saveEditBtn.click(); });
    assert.ok(calls.some((c) => c.path === '/workspace/sessions/root-sess/turns/t-done' && c.method === 'PATCH' && c.data?.message === 'Updated turn text'));

    // Skills `/` autocomplete inserts skill into composer
    const composer = host.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, composer, '/deploy'); });
    const skillListbox = host.querySelector('[role="listbox"][aria-label="Active skills"]');
    assert.ok(skillListbox, 'Expected slash command Skills autocomplete listbox');
    const skillOpt = skillListbox.querySelector('[role="option"]') as HTMLButtonElement;
    await act(async () => { skillOpt.click(); });
    assert.match(composer.value, /deploy-checklist|CHECKLIST_BODY/);

    // Empty text + dropped/attached file enables Send and submits empty message with attachment
    await act(async () => { setControlValue(dom, composer, ''); });
    const fileInput = host.querySelector('.attachment-controls input[type="file"]') as HTMLInputElement;
    const textFile = new dom.window.File(['hello attachment'], 'note.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [textFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    for (let i = 0; i < 30 && !host.querySelector('.attachment-chip'); i++) {
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    }
    assert.ok(host.querySelector('.attachment-chip'), 'Expected attachment chip to render before submit');
    const form = composer.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const sendCall = calls.find((c) => c.path === '/workspace/sessions/root-sess/messages' && c.method === 'POST');
    assert.ok(sendCall, 'Expected message submission with attachment and empty text');
    assert.equal(sendCall!.data.message, '');
    assert.equal(sendCall!.data.attachments[0].name, 'note.txt');

    // Compact conversation modal submits POST /compact
    const tokenBtn = [...host.querySelectorAll('button')].find((b) => (b.getAttribute('title') || '').includes('Click to compact')) as HTMLButtonElement;
    assert.ok(tokenBtn);
    await act(async () => { tokenBtn.click(); });
    const compactDialog = host.querySelector('[aria-label="Compact conversation"]');
    assert.ok(compactDialog);
    const submitCompactBtn = [...compactDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Compact')) as HTMLButtonElement;
    await act(async () => { submitCompactBtn.click(); });
    assert.ok(calls.some((c) => c.path === '/workspace/sessions/root-sess/compact' && c.method === 'POST'));

    // Sidebar delete button opens confirm modal and calls DELETE
    const delBtn = host.querySelector('button[aria-label="Delete Alt Fork"]') as HTMLButtonElement;
    assert.ok(delBtn);
    await act(async () => { delBtn.click(); });
    const delDialog = host.querySelector('[aria-label="Delete conversation"]');
    assert.ok(delDialog);
    const confirmDel = [...delDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Delete')) as HTMLButtonElement;
    await act(async () => { confirmDel.click(); });
    assert.ok(calls.some((c) => c.path === '/workspace/sessions/fork-sess' && c.method === 'DELETE'));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('AgentsPage renders crisp top-level tabs without legacy box, SettingsPage renders Approvals Center, and SearchCommandModal labels __global__', async () => {
  const dom = setupDom('http://localhost/settings?tab=approvals');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { AgentsPage, SettingsPage, SearchCommandModal } = await import('../src/web/pages.js');

  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method || 'GET';
    fetchCalls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const json = (data: any) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/workspace/plugins')) {
      return json({ plugins: [{ id: 'plg-1', name: 'custom-ext', kind: 'extension', status: 'draft', digest: 'abc123' }] });
    }
    if (url.includes('/api/workspace/actions/act-1/log')) {
      return json({ id: 'act-1', log: 'lazy loaded log line' });
    }
    if (url.includes('/api/workspace/actions/act-1/decision')) {
      return json({ id: 'act-1', status: 'completed' });
    }
    if (url.includes('/api/workspace/actions')) {
      return json({
        actions: [
          {
            id: 'act-1',
            kind: 'host',
            status: 'awaiting_approval',
            reason: 'Verify host command approval',
            action: { kind: 'host', command: 'echo ok', cwd: '/tmp' },
            workspaceSessionId: 'sess-global-1',
            projectId: '__global__',
            hasLog: true,
            created: '2026-11-22T10:00:00.000Z'
          }
        ]
      });
    }
    if (url.includes('/api/search')) {
      return json({
        sessions: [],
        changes: [],
        workspaceSessions: [{ id: 'ws-g1', title: 'Root Maintenance', projectId: '__global__', mode: 'host', status: 'idle' }]
      });
    }
    if (url.includes('/api/providers')) return json([]);
    if (url.includes('/api/access')) return json({ users: [], devices: [] });
    return json({});
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const wsValue = makeWorkspaceValue({
    state: {
      projects: [{ id: 'proj-1', name: 'Alpha Project' }],
      repos: [],
      jobs: [],
      changes: [],
      connections: [],
      agents: [{ id: 'ag-1', name: 'Planner', description: 'Plans work', projectId: 'proj-1', instructions: 'Plan first', tools: ['read'] }],
      resources: [{ id: 'res-1', name: 'release-skill', kind: 'skill', projectId: 'proj-1', description: 'Check release', content: 'Verify SHA', active: true, version: 1 }],
      admin: { actions: [], plugins: [{ id: 'plg-1', name: 'custom-ext', kind: 'extension', status: 'draft', digest: 'abc123' }] }
    }
  });

  try {
    // 1. SettingsPage (?tab=approvals) renders Approvals Center + lazy logs + decision
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(SettingsPage, { onTriggerReload: () => {}, reloading: false })
        )
      );
    });
    assert.match(host.textContent!, /Approvals Center/);
    assert.match(host.textContent!, /Verify host command approval/);
    const logSummary = [...host.querySelectorAll('summary')].find((s) => s.textContent?.includes('Show execution output'));
    assert.ok(logSummary, 'Expected Show execution output summary when hasLog is true');
    const logDetails = logSummary.closest('details') as HTMLDetailsElement;
    await act(async () => {
      logDetails.open = true;
      logDetails.dispatchEvent(new dom.window.Event('toggle'));
    });
    assert.ok(fetchCalls.some((c) => c.url.includes('/api/workspace/actions/act-1/log')));
    assert.match(host.textContent!, /lazy loaded log line/);
    const approveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve & Run')) as HTMLButtonElement;
    assert.ok(approveBtn);
    await act(async () => { approveBtn.click(); });
    assert.ok(fetchCalls.some((c) => c.url.includes('/api/workspace/actions/act-1/decision') && c.body?.decision === 'approve'));

    // 2. AgentsPage renders crisp tabs without Legacy integrations & resources box
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(AgentsPage, { onStartWithAgent: () => {} })
        )
      );
    });
    assert.ok(!host.textContent!.includes('Legacy integrations'), 'Misleading legacy summary must be removed');
    assert.match(host.textContent!, /Agent Identities/);
    assert.match(host.textContent!, /Skills & Prompts/);
    assert.match(host.textContent!, /MCP Servers/);
    assert.match(host.textContent!, /Pi Extensions & Packages/);

    const pluginsTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Pi Extensions & Packages')) as HTMLButtonElement;
    await act(async () => { pluginsTab.click(); });
    assert.match(host.textContent!, /custom-ext/);

    // 3. SearchCommandModal labels __global__ sessions as Global Admin
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(SearchCommandModal, {
            onClose: () => {},
            onNewSession: () => {},
            onNewAgent: () => {},
            onNewWorkflow: () => {},
            onNewDeployment: () => {},
            onNewRepo: () => {}
          })
        )
      );
    });
    const searchInput = host.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => { setControlValue(dom, searchInput, 'Root'); });
    await act(async () => { await new Promise((r) => setTimeout(r, 220)); });
    assert.match(host.textContent!, /Root Maintenance/);
    assert.match(host.textContent!, /Global Admin/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

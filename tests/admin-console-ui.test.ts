import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React, { act } from 'react';
import { createJsdomEnv, setControlValue, withAcceleratedTimers, installFakeIntervals } from './helpers/jsdom-react.js';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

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
  const env = createJsdomEnv({ url: 'http://localhost/chat/sess-1?project=__global__' });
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
    const linked = host.querySelector<HTMLButtonElement>('.ws-session-header [aria-label="Linked work"]')!;
    assert.equal(linked.getAttribute('aria-expanded'), 'false');
    assert.equal(host.querySelector('[aria-label="Linked background work"]'), null);
    await act(async () => linked.click());
    assert.equal(linked.getAttribute('aria-expanded'), 'true');
    const linkedBar = host.querySelector('[aria-label="Linked background work"]');
    assert.ok(linkedBar, 'Expected linkedJobs bar');
    const jobPill = [...linkedBar.querySelectorAll('button')].find((b) => b.textContent?.includes('Build job')) as HTMLButtonElement;
    assert.ok(jobPill);
    await act(async () => { jobPill.click(); });
    assert.ok(opened.includes('job:job-1'));

    // Unscoped host Commands toggle enables when File edits is ON even without scopeId
    assert.equal(host.querySelector('[aria-label="Linked background work"]'), null);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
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
    env.close();
  }
});

test('ChatWorkspace supports running turn inline approvals, sidebar fork/subagent trees & delete, skills autocomplete, empty-text attachment send, turn actions & compact modal', async () => {
  const intervals = installFakeIntervals();
  const env = createJsdomEnv({ url: 'http://localhost/chat/root-sess?project=proj-1' });
  const { dom } = env;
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
        tokens: { lastInputTokens: 32000, total: 2400, input: 2000, output: 400, contextWindow: 64000 },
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

    assert.ok(host.querySelector('.ws-composer [aria-label="Stop"]'));
    assert.equal(host.querySelector('.ws-send-btn'), null);
    // Transition mock session/turn to idle/completed and wait for poll refresh
    sessionRunning = false;
    await act(async () => { intervals.tick(760); });
    assert.equal((host.querySelector('textarea[aria-label="Message"]') as HTMLTextAreaElement).disabled, false);

    assert.equal(host.querySelector('.ws-composer [aria-label="Stop"]'), null);
    assert.ok(host.querySelector('.ws-send-btn[type="submit"]'));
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
    const add = host.querySelector<HTMLButtonElement>('[aria-label="Add attachments or skills"]')!;
    await act(async () => add.click());
    const resize = host.querySelector<HTMLInputElement>('.ws-add-menu input')!;
    const previous = resize.checked;
    await act(async () => resize.click());
    assert.equal(resize.checked, !previous);
    const insert = [...host.querySelectorAll<HTMLButtonElement>('.ws-add-menu button')].find(b => b.textContent?.includes('Insert skill'))!;
    await act(async () => insert.click());
    assert.ok(host.querySelector('[aria-label="Active skills"]'));
    assert.equal(add.getAttribute('aria-expanded'), 'false');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Close skills menu"]')!.click());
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

    // Compact conversation modal uses standard .modal-header, closes on Escape, and submits POST /compact
    const tokenBtn = host.querySelector<HTMLButtonElement>('[aria-label="Context window and usage"]')!;
    const openCompact = async () => {
      await act(async () => tokenBtn.click());
      const sheet = document.querySelector('.usage-context')!;
      assert.match(sheet.textContent!, /50% used/);
      assert.ok(sheet.querySelector('.usage-panel'));
      assert.ok(sheet.querySelector('a[href="/settings?tab=usage"]'));
      await act(async () => sheet.querySelector('button')!.click());
      assert.equal(document.querySelector('.usage-context'), null);
    };
    assert.ok(tokenBtn);
    await openCompact();
    let compactDialog = host.querySelector('[aria-label="Compact conversation"]');
    assert.ok(compactDialog);
    assert.ok(compactDialog.querySelector('header.modal-header'));
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(host.querySelector('[aria-label="Compact conversation"]'), null);
    await openCompact();
    compactDialog = host.querySelector('[aria-label="Compact conversation"]');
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
    try { await act(async () => root.unmount()); } finally { env.close(); intervals.restore(); }
  }
});

test('AgentsPage renders crisp top-level tabs without legacy box, SettingsPage renders Approvals Center, and SearchCommandModal labels __global__', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=approvals' });
  const { dom } = env;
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
    await withAcceleratedTimers(async () => {
      const searchInput = host.querySelector('input[role="combobox"]') as HTMLInputElement;
      await act(async () => { setControlValue(dom, searchInput, 'Root'); });
      await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    }, { factor: 25, minDelayMs: 50, minScaledMs: 5 });
    assert.match(host.textContent!, /Root Maintenance/);
    assert.match(host.textContent!, /Global Admin/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('handleQuickStart enforces commands && edits before sending allowCommands: true', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/chat?project=proj-1' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');

  const host = document.createElement('div');
  document.body.appendChild(host);
  let root = createRoot(host);
  const posts: Array<{ path: string; method: string; data?: any }> = [];
  let createdSeq = 0;

  const api = async (path: string, method = 'GET', data?: any) => {
    if (method === 'POST') posts.push({ path, method, data });
    if (path === '/workspace/projects/proj-1') {
      return {
        project: { id: 'proj-1', name: 'Alpha Project' },
        scopes: [{ id: 'sc-1', name: 'Web', directory: 'web' }],
        sessions: [],
        agents: [{ id: 'default', name: 'Orchestra' }],
        skills: [],
        sandbox: { available: false }
      };
    }
    if (path === '/workspace/projects/proj-1/connections') return [{ id: 'conn-1', name: 'Fixture' }];
    if (path.includes('/connections/') && path.endsWith('/models')) {
      return { models: [{ id: 'fixture', name: 'Fixture', reasoning: false }] };
    }
    if (path === '/workspace/projects/proj-1/sessions' && method === 'POST') {
      createdSeq += 1;
      return { id: `s-qs-${createdSeq}`, projectId: 'proj-1', title: 'Quick', agentName: 'Orchestra', mode: data?.mode || 'host', scopeId: data?.scopeId, status: 'idle', created: new Date().toISOString() };
    }
    if (path.endsWith('/messages') && method === 'POST') {
      return { id: `t-qs-${createdSeq}` };
    }
    return {
      session: { id: `s-qs-${createdSeq}`, projectId: 'proj-1', title: 'Quick', agentName: 'Orchestra', mode: 'host', status: 'idle' },
      turns: [],
      events: [],
      next: 0,
      hasMore: false,
      approvals: []
    };
  };

  try {
    // 1. Edits enabled, Commands unchecked -> allowCommands MUST be false
    dom.window.localStorage.setItem(
      'orchestra.workspace.permissions.proj-1',
      JSON.stringify({ allowEdits: true, allowCommands: false })
    );
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'proj-1', name: 'Alpha Project' }],
          repos: [],
          connections: [{ id: 'conn-1', name: 'Fixture', status: 'connected', models: [{ id: 'fixture', name: 'Fixture' }] }],
          projectId: 'proj-1',
          sessionId: null,
          canEdit: true,
          isAdmin: true,
          onProject: () => {},
          onSession: () => {}
        })
      );
    });
    const openingInput = host.querySelector('textarea[aria-label="Opening message"]') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, openingInput, 'Check status only'); });
    const startForm = openingInput.closest('form')!;
    await act(async () => {
      startForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const msg1 = posts.find((p) => p.path === '/workspace/sessions/s-qs-1/messages');
    assert.ok(msg1, 'Expected first QuickStart opening message POST');
    assert.equal(msg1.data.allowEdits, true);
    assert.equal(msg1.data.allowCommands, false, 'QuickStart must NOT enable allowCommands when commands is unchecked');

    // 2. Edits + Commands both checked for admin in host mode -> allowCommands is true
    await act(async () => root.unmount());
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    root = createRoot(host2);
    dom.window.localStorage.setItem(
      'orchestra.workspace.permissions.proj-1',
      JSON.stringify({ allowEdits: true, allowCommands: true })
    );
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'proj-1', name: 'Alpha Project' }],
          repos: [],
          connections: [{ id: 'conn-1', name: 'Fixture', status: 'connected', models: [{ id: 'fixture', name: 'Fixture' }] }],
          projectId: 'proj-1',
          sessionId: null,
          canEdit: true,
          isAdmin: true,
          onProject: () => {},
          onSession: () => {}
        })
      );
    });
    const openingInput2 = host2.querySelector('textarea[aria-label="Opening message"]') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, openingInput2, 'Run host command'); });
    await act(async () => {
      openingInput2.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const msg2 = posts.find((p) => p.path === '/workspace/sessions/s-qs-2/messages');
    assert.ok(msg2, 'Expected second QuickStart opening message POST');
    assert.equal(msg2.data.allowEdits, true);
    assert.equal(msg2.data.allowCommands, true);

    // 3. Non-admin in host mode -> allowCommands remains false even if stored commands=true
    await act(async () => root.unmount());
    const host3 = document.createElement('div');
    document.body.appendChild(host3);
    root = createRoot(host3);
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'proj-1', name: 'Alpha Project' }],
          repos: [],
          connections: [{ id: 'conn-1', name: 'Fixture', status: 'connected', models: [{ id: 'fixture', name: 'Fixture' }] }],
          projectId: 'proj-1',
          sessionId: null,
          canEdit: true,
          isAdmin: false,
          onProject: () => {},
          onSession: () => {}
        })
      );
    });
    const openingInput3 = host3.querySelector('textarea[aria-label="Opening message"]') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, openingInput3, 'Operator host attempt'); });
    await act(async () => {
      openingInput3.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const msg3 = posts.find((p) => p.path === '/workspace/sessions/s-qs-3/messages');
    assert.ok(msg3);
    assert.equal(msg3.data.allowCommands, false);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('PendingApprovalsDock Open chat navigates atomically across projects without project-mismatch error', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/chat/sess-alpha?project=proj-alpha' });
  const { dom } = env;
  document.getElementById('root')?.remove();
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true, writable: true });
  dom.window.localStorage.setItem('relay.device', 'test-token');
  const origFetch = globalThis.fetch;

  const nowIso = '2026-11-22T12:00:00.000Z';
  const betaAction = {
    id: 'act-beta-1',
    workspaceSessionId: 'sess-beta',
    projectId: 'proj-beta',
    kind: 'host',
    status: 'awaiting_approval',
    reason: 'Approve Beta host command',
    action: { kind: 'host', command: 'echo beta', cwd: '/tmp' },
    created: nowIso
  };
  const globalAction = {
    id: 'act-global-1',
    workspaceSessionId: 'sess-global',
    projectId: '__global__',
    kind: 'host',
    status: 'awaiting_approval',
    reason: 'Approve Global host command',
    action: { kind: 'host', command: 'echo global', cwd: '/tmp' },
    created: nowIso
  };

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (data: any) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/stream')) return new Response('Not found', { status: 404 });
    if (url.endsWith('/api/me')) return json({ user: { id: 'u1', name: 'Owner', role: 'owner' } });
    if (url.includes('/api/state')) {
      return json({
        revision: 1,
        projects: [
          { id: 'proj-alpha', name: 'Alpha' },
          { id: 'proj-beta', name: 'Beta' }
        ],
        repos: [],
        changes: [],
        jobs: [],
        workflows: [],
        connections: [{ id: 'conn-1', name: 'Anthropic', provider: 'anthropic', status: 'connected', ownerId: 'u1', shared: true }],
        deployments: [],
        previews: [],
        resources: [],
        agents: [],
        mcpServers: [],
        adminPendingCount: 2,
        admin: { actions: [betaAction, globalAction], plugins: [] }
      });
    }
    if (url.includes('/api/providers')) return json([]);
    if (url.includes('/api/workspace/actions')) return json({ actions: [betaAction, globalAction] });
    if (url.includes('/api/workspace/projects/proj-alpha/connections') || url.includes('/api/workspace/projects/proj-beta/connections') || url.includes('/api/workspace/projects/__global__/connections')) {
      return json([{ id: 'conn-1', name: 'Anthropic' }]);
    }
    if (url.includes('/api/workspace/connections/') && url.endsWith('/models')) {
      return json({ models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: false }] });
    }
    if (url.includes('/api/workspace/projects/proj-alpha')) {
      return json({
        project: { id: 'proj-alpha', name: 'Alpha' },
        sessions: [{ id: 'sess-alpha', projectId: 'proj-alpha', title: 'Alpha Chat', agentName: 'Orchestra', mode: 'host', status: 'idle', created: nowIso }],
        scopes: [],
        agents: [],
        sandbox: { available: false }
      });
    }
    if (url.includes('/api/workspace/projects/proj-beta')) {
      return json({
        project: { id: 'proj-beta', name: 'Beta' },
        sessions: [{ id: 'sess-beta', projectId: 'proj-beta', title: 'Beta Chat', agentName: 'Orchestra', mode: 'host', status: 'idle', created: nowIso }],
        scopes: [],
        agents: [],
        sandbox: { available: false }
      });
    }
    if (url.includes('/api/workspace/projects/__global__')) {
      return json({
        project: { id: '__global__', name: 'Global Admin Workspace' },
        sessions: [{ id: 'sess-global', projectId: '__global__', title: 'Global Chat', agentName: 'Orchestra', mode: 'host', status: 'idle', created: nowIso }],
        scopes: [],
        agents: [],
        sandbox: { available: false }
      });
    }
    if (url.includes('/api/workspace/sessions/sess-alpha?')) {
      return json({
        session: { id: 'sess-alpha', projectId: 'proj-alpha', title: 'Alpha Chat', agentName: 'Orchestra', mode: 'host', status: 'idle' },
        turns: [{ id: 'ta-1', sessionId: 'sess-alpha', message: 'Alpha opening prompt', status: 'completed', created: nowIso }],
        events: [{ seq: 1, type: 'user', data: { turnId: 'ta-1', text: 'Alpha opening prompt' }, created: nowIso }],
        next: 1,
        hasMore: false,
        approvals: [],
        actions: []
      });
    }
    if (url.includes('/api/workspace/sessions/sess-beta?')) {
      return json({
        session: { id: 'sess-beta', projectId: 'proj-beta', title: 'Beta Chat', agentName: 'Orchestra', mode: 'host', status: 'idle' },
        turns: [{ id: 'tb-1', sessionId: 'sess-beta', message: 'Beta prompt payload', status: 'completed', created: nowIso }],
        events: [{ seq: 1, type: 'user', data: { turnId: 'tb-1', text: 'Beta prompt payload' }, created: nowIso }],
        next: 1,
        hasMore: false,
        approvals: [],
        actions: [betaAction]
      });
    }
    if (url.includes('/api/workspace/sessions/sess-global?')) {
      return json({
        session: { id: 'sess-global', projectId: '__global__', title: 'Global Chat', agentName: 'Orchestra', mode: 'host', status: 'idle' },
        turns: [{ id: 'tg-1', sessionId: 'sess-global', message: 'Global prompt payload', status: 'completed', created: nowIso }],
        events: [{ seq: 1, type: 'user', data: { turnId: 'tg-1', text: 'Global prompt payload' }, created: nowIso }],
        next: 1,
        hasMore: false,
        approvals: [],
        actions: [globalAction]
      });
    }
    return json({});
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  clearApiCache();
  const { App } = await import('../src/web/main.js');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    await act(async () => { root.render(React.createElement(App)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

    assert.match(host.textContent!, /Alpha opening prompt/);
    const dock = host.querySelector('[aria-label="Pending admin approvals"]')!;
    assert.ok(dock, 'Expected PendingApprovalsDock');
    const betaRow = [...dock.querySelectorAll('.ws-approval-dock-row')].find((r) => r.textContent?.includes('Approve Beta host command'))!;
    assert.ok(betaRow);
    const openBetaBtn = betaRow.querySelector('button.ws-approval-dock-link') as HTMLButtonElement;
    assert.ok(openBetaBtn);

    await act(async () => { openBetaBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

    assert.equal(dom.window.location.pathname, '/chat/sess-beta');
    assert.equal(dom.window.location.search, '?project=proj-beta');
    assert.match(host.textContent!, /Beta prompt payload/);
    assert.doesNotMatch(host.textContent!, /This session belongs to another project/);

    // Also jump from proj-beta to __global__ via PendingApprovalsDock
    const dock2 = host.querySelector('[aria-label="Pending admin approvals"]')!;
    const toggleBtn = dock2.querySelector('button.ws-approval-dock-toggle') as HTMLButtonElement | null;
    if (toggleBtn) {
      await act(async () => { toggleBtn.click(); });
    }
    const globalRow = [...dock2.querySelectorAll('.ws-approval-dock-row')].find((r) => r.textContent?.includes('Approve Global host command'))!;
    assert.ok(globalRow);
    const openGlobalBtn = globalRow.querySelector('button.ws-approval-dock-link') as HTMLButtonElement;
    await act(async () => { openGlobalBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

    assert.equal(dom.window.location.pathname, '/chat/sess-global');
    assert.equal(dom.window.location.search, '?project=__global__');
    assert.match(host.textContent!, /Global prompt payload/);
    assert.doesNotMatch(host.textContent!, /This session belongs to another project/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('Virtual __global__ project does not leak into non-workspace pages, modals, or sidebar project filter', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/agents?project=__global__' });
  const { dom } = env;
  document.getElementById('root')?.remove();
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true, writable: true });
  dom.window.localStorage.setItem('relay.device', 'test-token');
  const origFetch = globalThis.fetch;

  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: any) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    fetchCalls.push({ url, method, body });
    const json = (data: any) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/stream')) return new Response('Not found', { status: 404 });
    if (url.endsWith('/api/me')) return json({ user: { id: 'admin-1', name: 'Admin', role: 'owner' } });
    if (url.includes('/api/state')) {
      return json({
        revision: 1,
        projects: [{ id: 'proj-1', name: 'Alpha Project' }],
        repos: [{ id: 'repo-1', projectId: 'proj-1', name: 'alpha-repo', status: 'ready', base: 'main' }],
        jobs: [],
        changes: [],
        workflows: [],
        connections: [],
        deployments: [{ id: 'dep-1', projectId: 'proj-1', repoId: 'repo-1', branch: 'feat', status: 'stopped' }],
        previews: [],
        agents: [{ id: 'ag-1', name: 'Planner', projectId: 'proj-1', instructions: 'Plan first', tools: ['workspace'] }],
        resources: [{ id: 'res-1', name: 'release-skill', kind: 'skill', projectId: 'proj-1', content: 'Verify', active: true, version: 1 }],
        mcpServers: [{ id: 'mcp-1', name: 'Git MCP', type: 'stdio', command: 'npx', projectId: 'proj-1', enabled: true }],
        adminPendingCount: 0,
        admin: { actions: [], plugins: [] }
      });
    }
    if (url.includes('/api/workspace/plugins')) return json({ plugins: [] });
    if (url.includes('/api/workspace/projects/')) return json({ sessions: [], scopes: [], agents: [], sandbox: { available: false } });
    if (url.includes('/api/workspace/actions')) return json({ actions: [] });
    if (url.includes('/api/resources') && method === 'POST') return json({ id: 'res-new', name: body.name, active: false, version: 1 });
    return json({});
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  clearApiCache();
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { AgentsPage, AgentModal, McpServerModal, NewRepoModal, DeploymentsPage } = await import('../src/web/pages.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');
  const { App } = await import('../src/web/main.js');

  const host = document.createElement('div');
  document.body.appendChild(host);
  let root = createRoot(host);
  const wsValue = makeWorkspaceValue({
    project: '__global__',
    state: {
      projects: [{ id: 'proj-1', name: 'Alpha Project' }],
      repos: [{ id: 'repo-1', projectId: 'proj-1', name: 'alpha-repo', status: 'ready', base: 'main' }],
      jobs: [],
      changes: [],
      connections: [],
      deployments: [{ id: 'dep-1', projectId: 'proj-1', repoId: 'repo-1', branch: 'feat', status: 'stopped' }],
      previews: [],
      agents: [{ id: 'ag-1', name: 'Planner', projectId: 'proj-1', instructions: 'Plan first', tools: ['workspace'] }],
      resources: [{ id: 'res-1', name: 'release-skill', kind: 'skill', projectId: 'proj-1', content: 'Verify', active: true, version: 1 }],
      mcpServers: [{ id: 'mcp-1', name: 'Git MCP', type: 'stdio', command: 'npx', projectId: 'proj-1', enabled: true }],
      admin: { actions: [], plugins: [] }
    }
  });

  try {
    // 1. AgentsPage under project='__global__' shows proj-1 items and creates resource without '__global__'
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(AgentsPage, { onStartWithAgent: () => {} })
        )
      );
    });
    assert.match(host.textContent!, /Planner/);
    const skillsTab = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Skills & Prompts')) as HTMLButtonElement;
    await act(async () => { skillsTab.click(); });
    assert.match(host.textContent!, /release-skill/);
    const newSkillBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('New skill / prompt')) as HTMLButtonElement;
    await act(async () => { newSkillBtn.click(); });

    const modalSel = host.querySelector('.modal select') as HTMLSelectElement;
    assert.equal(modalSel.value, '', 'Resource modal scope must default to workspace-wide "" instead of __global__');
    const nameInput = host.querySelector('.modal input[placeholder="review-checklist"]') as HTMLInputElement;
    const contentArea = host.querySelector('.modal textarea') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(dom, nameInput, 'global-safe-skill');
      setControlValue(dom, contentArea, 'Always verify');
    });
    const saveBtn = [...host.querySelectorAll('.modal button')].find((b) => b.textContent?.includes('Create & activate')) as HTMLButtonElement;
    await act(async () => { saveBtn.click(); });
    const resPost = fetchCalls.find((c) => c.url.endsWith('/api/resources') && c.method === 'POST');
    assert.ok(resPost);
    assert.equal(resPost.body.projectId, undefined, 'POST /api/resources must not send projectId: __global__');

    // 2. AgentModal & McpServerModal & NewRepoModal under project='__global__'
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(AgentModal, { onClose: () => {} })
        )
      );
    });
    const agName = host.querySelector('.modal input[placeholder*="Principal Reviewer"]') as HTMLInputElement;
    const agInst = host.querySelector('.modal textarea') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(dom, agName, 'Safe Agent');
      setControlValue(dom, agInst, 'Be careful');
    });
    await act(async () => {
      ([...host.querySelectorAll('.modal button')].find((b) => b.textContent?.includes('Create agent')) as HTMLButtonElement).click();
    });
    const agPost = fetchCalls.find((c) => c.url.endsWith('/api/agents') && c.method === 'POST');
    assert.ok(agPost);
    assert.equal(agPost.body.projectId, undefined);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(McpServerModal, { onClose: () => {} })
        )
      );
    });
    const mcpName = host.querySelector('.modal input[placeholder*="Filesystem MCP"]') as HTMLInputElement;
    const mcpCmd = host.querySelector('.modal input[placeholder*="npx, uvx"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, mcpName, 'Safe MCP');
      setControlValue(dom, mcpCmd, 'npx');
    });
    await act(async () => {
      ([...host.querySelectorAll('.modal button')].find((b) => b.textContent?.includes('Add MCP server')) as HTMLButtonElement).click();
    });
    const mcpPost = fetchCalls.find((c) => c.url.endsWith('/api/mcp-servers') && c.method === 'POST');
    assert.ok(mcpPost);
    assert.equal(mcpPost.body.projectId, undefined);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(NewRepoModal, { defaultProjectId: '__global__', onNewProject: () => {}, onDone: async () => {}, onClose: () => {} })
        )
      );
    });
    const repoProjSel = host.querySelector('.modal select') as HTMLSelectElement;
    assert.equal(repoProjSel.value, 'proj-1', 'NewRepoModal must normalize __global__ to a real project');

    // 3. DeploymentsPage cleanup under project='__global__'
    let cleanupConfirm: any = null;
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: { ...wsValue, modal: (node: any) => { cleanupConfirm = node; } } },
          React.createElement(DeploymentsPage, {})
        )
      );
    });
    const clearBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear stopped (1)')) as HTMLButtonElement;
    assert.ok(clearBtn, 'DeploymentsPage under __global__ must still show stopped deployments across projects');
    await act(async () => { clearBtn.click(); });
    assert.ok(cleanupConfirm);
    await act(async () => { await cleanupConfirm.props.onConfirm(); });
    const cleanupPost = fetchCalls.find((c) => c.url.endsWith('/api/deployments/cleanup') && c.method === 'POST');
    assert.ok(cleanupPost);
    assert.equal(cleanupPost.body.projectId, undefined, 'Deployments cleanup must not send projectId: __global__');

    // 4. ProjectWorkspace under project='__global__' shows directory instead of Project unavailable
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(ProjectWorkspace, {})
        )
      );
    });
    assert.match(host.textContent!, /Your projects/);
    assert.match(host.textContent!, /Alpha Project/);
    assert.doesNotMatch(host.textContent!, /Project unavailable/);

    // 5. App unified sidebar shows Projects list (no select dropdown) and includes Global Admin entry for admins
    await act(async () => root.unmount());
    const hostApp = document.createElement('div');
    document.body.appendChild(hostApp);
    root = createRoot(hostApp);
    await act(async () => { root.render(React.createElement(App)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    assert.equal(hostApp.querySelector('select[aria-label="Project filter"]'), null, 'Sidebar must not use a project select dropdown');
    const globalEntry = [...hostApp.querySelectorAll('aside.sidebar button')].find((b) =>
      b.textContent?.includes('Global Admin')
    );
    assert.ok(globalEntry, 'Unified sidebar must include Global Admin entry for admins');
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('SettingsPage drops pendingApprovalsCount to 0 on resolve and TranscriptTimeline handles mixed missing/present timestamps cleanly', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=approvals' });
  const origFetch = globalThis.fetch;

  let actionStatus = 'awaiting_approval';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (data: any) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/workspace/actions/act-1/decision')) {
      actionStatus = 'completed';
      return json({ id: 'act-1', status: 'completed' });
    }
    if (url.includes('/api/workspace/actions')) {
      return json({
        actions: [
          {
            id: 'act-1',
            kind: 'host',
            status: actionStatus,
            reason: 'Last pending approval',
            action: { kind: 'host', command: 'echo done', cwd: '/tmp' },
            projectId: '__global__',
            created: '2026-11-22T10:00:00.000Z'
          }
        ]
      });
    }
    if (url.includes('/api/providers')) return json([]);
    if (url.includes('/api/access')) return json({ users: [], devices: [] });
    return json({});
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SettingsPage } = await import('../src/web/pages.js');
  const { TranscriptTimeline } = await import('../src/web/workspace/TranscriptTimeline.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const wsValue = makeWorkspaceValue({
    state: {
      projects: [],
      repos: [],
      jobs: [],
      changes: [],
      connections: [],
      agents: [],
      resources: [],
      adminPendingCount: 1, // Deliberately stays stale at 1 after refresh() is a no-op
      admin: { actions: [], plugins: [] }
    }
  });

  try {
    // 1. SettingsPage badge drops to 0 (no stale adminPendingCount fallback)
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(SettingsPage, { onTriggerReload: () => {}, reloading: false })
        )
      );
    });
    const approvalsTabBefore = [...host.querySelectorAll('nav.tabs button')].find((b) => b.textContent?.includes('Approvals'))!;
    assert.equal(approvalsTabBefore.querySelector('.count')?.textContent?.trim(), '1');

    const approveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve & Run')) as HTMLButtonElement;
    await act(async () => { approveBtn.click(); });

    const approvalsTabAfter = [...host.querySelectorAll('nav.tabs button')].find((b) => b.textContent?.includes('Approvals'))!;
    assert.equal(approvalsTabAfter.querySelector('.count'), null, 'Pending count badge must clear to 0 even before state.adminPendingCount refreshes');

    // 2. TranscriptTimeline sorts mixed valid and missing timestamps deterministically
    await act(async () => {
      root.render(
        React.createElement(TranscriptTimeline, {
          session: { id: 's-sort', projectId: '__global__', title: 'Sort test', agentName: 'Orchestra', mode: 'host', permissionMode: 'manual', status: 'idle', created: '2026-11-22T10:00:00.000Z' },
          sessions: [],
          items: [
            { kind: 'user', id: 'u1', seq: 1, turnId: 't1', text: 'First timestamped msg', created: '2026-11-22T10:00:00.000Z' },
            { kind: 'assistant', id: 'a1', seq: 2, turnId: 't1', agentName: 'Orchestra', text: 'Untimestamped middle reply' },
            { kind: 'user', id: 'u2', seq: 3, turnId: 't2', text: 'Later timestamped msg', created: '2026-11-22T10:05:00.000Z' }
          ],
          turns: [],
          compactions: [{ id: 'c-no-ts', summary: 'Untimestamped compaction' }],
          actions: [
            { id: 'act-no-ts', kind: 'host', status: 'completed', reason: 'Untimestamped standalone action', action: { kind: 'host', command: 'pwd', cwd: '/tmp' } },
            { id: 'act-mid-ts', kind: 'host', status: 'completed', reason: 'Midpoint timestamped action', action: { kind: 'host', command: 'date', cwd: '/tmp' }, created: '2026-11-22T10:02:00.000Z' }
          ],
          active: false,
          canEdit: true,
          isAdmin: true,
          transcriptRef: { current: null },
          transcriptEndRef: { current: null },
          onTranscriptScroll: () => {},
          onSelectSession: () => {},
          onUseStarterPrompt: () => {}
        })
      );
    });
    const text = host.textContent || '';
    const idxNoTsAct = text.indexOf('Untimestamped standalone action');
    const idxFirst = text.indexOf('First timestamped msg');
    const idxMiddle = text.indexOf('Untimestamped middle reply');
    const idxMidAct = text.indexOf('Midpoint timestamped action');
    const idxLater = text.indexOf('Later timestamped msg');
    assert.ok(idxNoTsAct !== -1 && idxFirst !== -1 && idxMiddle !== -1 && idxMidAct !== -1 && idxLater !== -1);
    assert.ok(idxFirst < idxMiddle, 'Untimestamped stream item inherits previous timestamp order');
    assert.ok(idxMiddle < idxMidAct && idxMidAct < idxLater, 'Midpoint action stays strictly between earlier and later items');
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React, { act } from 'react';
import { createJsdomEnv, setControlValue } from './helpers/jsdom-react.js';

function makeWorkspaceValue(overrides: Record<string, any> = {}): any {
  return {
    me: { id: "u1", name: "Owner", role: "owner" },
    state: {
      projects: [],
      repos: [],
      changes: [],
      jobs: [],
      workflows: [],
      workspaceSessions: [],
      connections: [],
      deployments: [],
      previews: [],
      resources: [],
      agents: [],
      mcpServers: [],
      adminPendingCount: 0,
      admin: { actions: [], plugins: [] }
    },
    catalog: [],
    refresh: async () => {},
    project: "all",
    setProject: () => {},
    go: () => {},
    notify: () => {},
    modal: () => {},
    close: () => {},
    run: async (fn: () => Promise<any>) => {
      await fn();
      return true;
    },
    isAdmin: true,
    canEdit: true,
    theme: "dark",
    setTheme: () => {},
    ...overrides
  };
}

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

test('HomePage selects most recently active project (not projects[0]), starts & sends quick prompt, and renders attention/continue/projects/feeds', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const { dom } = env;
  const origFetch = globalThis.fetch;

  const calls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    const json = (data: any) =>
      new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });

    if (url === '/api/workspace/projects/p-recent/connections') {
      return json([{ id: 'c1', name: 'OpenAI' }]);
    }
    if (url === '/api/workspace/projects/p-recent/connections/c1/models') {
      return json({ models: [{ id: 'gpt-5', name: 'GPT-5' }] });
    }
    if (url === '/api/workspace/projects/p-recent/sessions' && method === 'POST') {
      return json({ id: 'ws-new', projectId: 'p-recent', title: 'New conversation', status: 'idle' });
    }
    if (url === '/api/workspace/sessions/ws-new/messages' && method === 'POST') {
      return json({ id: 'turn-1', status: 'queued' });
    }
    return json({});
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  clearApiCache();
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { HomePage } = await import('../src/web/pages/home-page.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const openedChats: Array<[string, string]> = [];
  const openedProjects: string[] = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              me: { id: 'u1', name: 'Dominik Admin', role: 'owner' },
              isAdmin: true,
              canEdit: true,
              state: {
                projects: [
                  { id: 'p-first', name: 'Dormant Alpha', updated: '2026-01-01T00:00:00Z' },
                  { id: 'p-recent', name: 'Active Beta', updated: '2026-01-02T00:00:00Z' }
                ],
                repos: [{ id: 'r1', projectId: 'p-recent', name: 'beta-repo', status: 'ready' }],
                changes: [
                  {
                    id: 'chg-1',
                    projectId: 'p-recent',
                    repoId: 'r1',
                    title: 'Fix race condition',
                    status: 'open',
                    conflict: true,
                    updated: '2026-12-08T09:00:00Z'
                  }
                ],
                jobs: [
                  {
                    id: 'job-1',
                    projectId: 'p-recent',
                    repoId: 'r1',
                    title: 'Nightly test suite',
                    status: 'failed',
                    updated: '2026-12-08T09:30:00Z'
                  }
                ],
                deployments: [{ id: 'dep-1', projectId: 'p-recent', repoId: 'r1', status: 'running' }],
                workspaceSessions: [
                  {
                    id: 'ws-1',
                    projectId: 'p-recent',
                    title: 'Investigate latency',
                    agentName: 'Ada',
                    mode: 'host',
                    status: 'idle',
                    pinned: true,
                    archived: false,
                    pendingApprovalCount: 1,
                    lastActivity: '2026-12-08T10:00:00Z'
                  }
                ],
                adminPendingCount: 2
              }
            })
          },
          React.createElement(HomePage, {
            onOpenChat: (sid: string, pid: string) => openedChats.push([sid, pid]),
            onNewChat: () => {},
            onOpenProject: (pid: string) => openedProjects.push(pid),
            onNewProject: () => {}
          })
        )
      );
    });

    // 1. Project selector defaults to most recently active project (p-recent), NOT projects[0] (p-first)
    const projSel = host.querySelector('select[aria-label="Target project"]') as HTMLSelectElement;
    assert.ok(projSel);
    assert.equal(projSel.value, 'p-recent');

    // 2. Active projects sorted by real activity + Global Admin card shown for admins
    const projectHeadings = [...host.querySelectorAll('.home-project-card h3')].map((h) => h.textContent?.trim());
    assert.deepEqual(projectHeadings, ['Active Beta', 'Dormant Alpha', 'Global Admin']);

    // 3. Needs your attention shows approval, admin approvals, conflict change, and failed task run
    const attention = host.querySelector('.home-attention');
    assert.ok(attention, 'Needs your attention section should render when items exist');
    assert.match(attention.textContent!, /Investigate latency/);
    assert.match(attention.textContent!, /2 pending admin approvals/);
    assert.match(attention.textContent!, /Fix race condition/);
    assert.match(attention.textContent!, /Nightly test suite/);

    // 4. Continue working shows session card
    assert.match(host.querySelector('.home-continue-grid')?.textContent || '', /Investigate latency/);

    // 5. Submit quick prompt -> creates session, dispatches message, navigates to /chat/:id?project=:pid
    const textarea = host.querySelector('textarea[aria-label="What would you like to work on?"]') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(dom, textarea, 'Audit caching layer');
    });
    const form = textarea.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(openedChats, [['ws-new', 'p-recent']]);
    const msgCall = calls.find((c) => c.url === '/api/workspace/sessions/ws-new/messages' && c.method === 'POST');
    assert.ok(msgCall);
    assert.equal(msgCall.body.message, 'Audit caching layer');
    assert.equal(msgCall.body.connectionId, 'c1');
    assert.equal(msgCall.body.model, 'gpt-5');

    // 6. Quiet state hides Needs Your Attention & admin with 0 projects falls back to Global Admin
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: true,
              canEdit: true,
              state: {
                projects: [],
                repos: [],
                changes: [],
                jobs: [],
                deployments: [],
                workspaceSessions: [],
                adminPendingCount: 0
              }
            })
          },
          React.createElement(HomePage, {
            onOpenChat: () => {},
            onNewChat: () => {},
            onOpenProject: () => {},
            onNewProject: () => {}
          })
        )
      );
    });
    assert.equal(host.querySelector('.home-attention'), null, 'Needs your attention must be hidden when empty');
    const fallbackSel = host.querySelector('select[aria-label="Target project"]') as HTMLSelectElement;
    assert.equal(fallbackSel.value, '__global__', 'Admin with no projects defaults to Global Admin');
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('SearchCommandModal shows recent state.workspaceSessions when query is empty', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SearchCommandModal } = await import('../src/web/pages/modals-search.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const opened: Array<[string, string]> = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: {
                projects: [{ id: 'p1', name: 'Core' }],
                repos: [],
                jobs: [],
                changes: [],
                workspaceSessions: [
                  {
                    id: 'ws-recent',
                    projectId: 'p1',
                    title: 'Debug webhook retries',
                    agentName: 'Orchestra',
                    mode: 'host',
                    status: 'idle',
                    archived: false,
                    lastActivity: '2026-12-08T11:00:00Z'
                  }
                ]
              }
            })
          },
          React.createElement(SearchCommandModal, {
            onClose: () => {},
            onOpenWorkspaceSession: (id: string, pid: string) => opened.push([id, pid]),
            onNewSession: () => {},
            onNewAgent: () => {},
            onNewWorkflow: () => {},
            onNewDeployment: () => {},
            onNewRepo: () => {}
          })
        )
      );
    });

    assert.match(host.textContent!, /Recent Conversations/);
    assert.match(host.textContent!, /Debug webhook retries/);
    const opt = [...host.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes('Debug webhook retries')
    ) as HTMLButtonElement;
    assert.ok(opt);
    await act(async () => {
      opt.click();
    });
    assert.deepEqual(opened, [['ws-recent', 'p1']]);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

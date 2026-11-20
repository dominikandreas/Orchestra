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

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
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

test('SystemAssistantPage renders pending deploy & host approvals inline in chat, in the bottom dock, and in the Approvals tab', async () => {
  const dom = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { SystemAssistantPage } = await import('../src/web/admin-console.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  const sha = 'f1234567890abcdef1234567890abcdef1234567';
  const calls: Array<{ path: string; method: string; data?: any }> = [];

  const deployAction: any = {
    id: 'act-deploy-1',
    threadId: 'thread-1',
    runId: 'run-1',
    kind: 'deploy',
    status: 'awaiting_approval',
    approvalMode: 'manual',
    reason: 'Deploy verified build with inline chat approvals',
    created: '2026-11-20T14:00:00.000Z',
    action: { kind: 'deploy', deploymentId: 'rel-1', sha },
    releaseSummary: {
      id: 'rel-1',
      sha,
      status: 'ready',
      health: 'passed',
      verifiedAt: '2026-11-20T13:55:00.000Z',
      source: 'main',
    },
  };
  const standaloneHostAction: any = {
    id: 'act-host-2',
    threadId: 'thread-1',
    kind: 'host',
    status: 'awaiting_approval',
    approvalMode: 'manual',
    reason: 'Verify unit status before reload',
    created: '2026-11-20T14:02:00.000Z',
    action: { kind: 'host', command: 'systemctl status orchestra-workspace --no-pager', cwd: '/srv/orchestra', timeout: 30 },
  };
  const otherThreadAction: any = {
    id: 'act-other-3',
    threadId: 'thread-2',
    kind: 'host',
    status: 'awaiting_approval',
    approvalMode: 'manual',
    reason: 'Clear stale cache in thread 2',
    created: '2026-11-20T14:03:00.000Z',
    action: { kind: 'host', command: 'rm -rf /tmp/cache' },
  };

  let snapshotActions = [deployAction, standaloneHostAction, otherThreadAction];
  const threadsById: Record<string, any> = {
    'thread-1': {
      thread: { id: 'thread-1', title: 'Deploy chat', permissionMode: 'manual' },
      messages: [
        { id: 'm-user', role: 'user', runId: 'run-1', text: 'Prepare release and ask me to deploy', created: '2026-11-20T13:59:00.000Z' },
        { id: 'm-asst', role: 'assistant', runId: 'run-1', text: 'Release is ready for your approval below.', created: '2026-11-20T14:00:05.000Z' },
      ],
      runs: [{ id: 'run-1', threadId: 'thread-1', status: 'completed', events: [] }],
      actions: [deployAction, standaloneHostAction],
      compactions: [],
      tokens: { input: 100, output: 50, total: 150 },
    },
    'thread-2': {
      thread: { id: 'thread-2', title: 'Cache cleanup', permissionMode: 'manual' },
      messages: [
        { id: 'm2-asst', role: 'assistant', runId: 'run-2', text: 'Pending cleanup check.', created: '2026-11-20T14:03:10.000Z' },
      ],
      runs: [{ id: 'run-2', threadId: 'thread-2', status: 'completed', events: [] }],
      actions: [otherThreadAction],
      compactions: [],
      tokens: { input: 20, output: 10, total: 30 },
    },
  };

  const api = async (path: string, method = 'GET', data?: any) => {
    calls.push({ path, method, data });
    if (path.startsWith('/admin?')) {
      return structuredClone({
        threads: [
          { id: 'thread-1', title: 'Deploy chat', permissionMode: 'manual', updated: '2026-11-20T14:00:05.000Z' },
          { id: 'thread-2', title: 'Cache cleanup', permissionMode: 'manual', updated: '2026-11-20T14:03:10.000Z' },
        ],
        runs: [],
        actions: snapshotActions,
        plugins: [],
        selfJobs: [],
        deployments: [],
        skills: [],
      });
    }
    if (path.startsWith('/admin/threads/')) {
      const id = path.split('/')[3].split('?')[0];
      return structuredClone(threadsById[id]);
    }
    if (method === 'POST' && path.startsWith('/admin/actions/') && path.endsWith('/decision')) {
      const actionId = path.split('/')[3];
      const nextStatus = data?.decision === 'approve' ? 'completed' : 'rejected';
      snapshotActions = snapshotActions.map((a) => (a.id === actionId ? { ...a, status: nextStatus } : a));
      for (const tid of Object.keys(threadsById)) {
        threadsById[tid].actions = threadsById[tid].actions.map((a: any) =>
          a.id === actionId ? { ...a, status: nextStatus } : a
        );
      }
      return structuredClone(snapshotActions.find((a) => a.id === actionId));
    }
    return {};
  };

  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(SystemAssistantPage, {
          api,
          me: { id: 'admin-1', name: 'Admin', role: 'owner' },
          state: { projects: [], repos: [], jobs: [], connections: [], changes: [] },
          catalog: [],
          context: { page: 'assistant' },
          onJob: () => {},
          refresh: async () => {},
          initialThreadId: 'thread-1',
        })
      );
    });
    await flush();

    // 1) User message turn (sharing runId='run-1') must NOT render the card; Assistant turn MUST render it once
    const turns = [...host.querySelectorAll('article.turn')];
    const userTurn = turns.find((el) => el.classList.contains('turn-user'))!;
    const assistantTurn = turns.find((el) => el.classList.contains('turn-agent') && !el.classList.contains('turn-action'))!;
    assert.ok(userTurn);
    assert.ok(assistantTurn);
    assert.equal(userTurn.querySelector('[data-action-id="act-deploy-1"]'), null);

    const inlineDeployCard = assistantTurn.querySelector('[data-action-id="act-deploy-1"]');
    assert.ok(inlineDeployCard, 'Deploy card should render inside assistant turn');
    assert.match(inlineDeployCard!.textContent!, /Deployment activation/);
    assert.match(inlineDeployCard!.textContent!, /Restarts Orchestra/);
    assert.match(inlineDeployCard!.textContent!, /Health: passed/);
    assert.match(inlineDeployCard!.textContent!, /Approve & Deploy/);

    // 2) Standalone host action renders as .turn-action in timeline
    const standaloneCard = host.querySelector('.turn-action [data-action-id="act-host-2"]');
    assert.ok(standaloneCard, 'Thread-level action without runId should render in chat timeline');
    assert.match(standaloneCard!.textContent!, /systemctl status orchestra-workspace/);

    // 3) PendingApprovalsDock renders above composer with in-thread items + 1 more pending toggle
    const dock = host.querySelector('.assistant-approval-dock');
    assert.ok(dock, 'PendingApprovalsDock should be visible above composer');
    assert.match(dock!.textContent!, /Approve & Deploy/);
    assert.match(dock!.textContent!, /1 more pending approval/);

    // 4) Reject host action directly from inline card
    const rejectHostBtn = [...standaloneCard!.querySelectorAll('button')].find((b) => b.textContent?.includes('Reject'))!;
    await act(async () => {
      rejectHostBtn.click();
    });
    await flush();
    const hostDecision = calls.find((c) => c.path === '/admin/actions/act-host-2/decision');
    assert.deepEqual(hostDecision?.data, { decision: 'reject' });
    assert.equal(host.querySelector('[data-action-id="act-host-2"]')?.getAttribute('data-action-status'), 'rejected');

    // 5) Approve deploy action directly from inline chat card -> shows restart banner + removes from dock
    const approveDeployBtn = [...host.querySelector('.turn-agent [data-action-id="act-deploy-1"] button') ? host.querySelectorAll('.turn-agent [data-action-id="act-deploy-1"] button') : []]
      .find((b) => b.textContent?.includes('Approve & Deploy')) as HTMLButtonElement;
    assert.ok(approveDeployBtn);
    await act(async () => {
      approveDeployBtn.click();
    });
    await flush();
    const deployDecision = calls.find((c) => c.path === '/admin/actions/act-deploy-1/decision');
    assert.deepEqual(deployDecision?.data, { decision: 'approve' });
    assert.ok(host.querySelector('.assistant-restart-banner'), 'Restart status banner should appear on deploy approval');

    // 6) Switch to Approvals tab -> renders rich AdminActionCard variant="list" with "Chat" button
    const approvalsTabBtn = [...host.querySelectorAll('.assistant-nav-tab')].find((b) => b.textContent?.includes('Approvals')) as HTMLButtonElement;
    assert.ok(approvalsTabBtn);
    await act(async () => {
      approvalsTabBtn.click();
    });
    await flush();
    const listCards = host.querySelectorAll('.assistant-action-card.variant-list');
    assert.equal(listCards.length, 3);
    const otherCard = host.querySelector('[data-action-id="act-other-3"].variant-list')!;
    assert.ok(otherCard);
    const openChatBtn = [...otherCard.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Chat') as HTMLButtonElement;
    assert.ok(openChatBtn);

    // 7) Clicking "Chat" on Approvals card opens thread-2 in chat tab
    await act(async () => {
      openChatBtn.click();
    });
    await flush();
    assert.match(host.textContent!, /Pending cleanup check/);
    assert.ok(host.querySelector('.assistant-approval-dock'));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('SystemAssistantPage renders pending approval immediately inside an unfinalized live running turn', async () => {
  const dom = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { SystemAssistantPage } = await import('../src/web/admin-console.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  const liveDeploy: any = {
    id: 'act-live-deploy',
    threadId: 'thread-live',
    runId: 'run-live',
    kind: 'deploy',
    status: 'awaiting_approval',
    reason: 'Live turn requesting release deployment approval',
    created: '2026-11-20T15:00:00.000Z',
    action: { kind: 'deploy', deploymentId: 'rel-live', sha: '1'.repeat(40) },
    releaseSummary: { id: 'rel-live', sha: '1'.repeat(40), status: 'ready', health: 'passed' },
  };

  const api = async (path: string) => {
    if (path.startsWith('/admin?')) {
      return {
        threads: [{ id: 'thread-live', title: 'Live thread', permissionMode: 'manual' }],
        runs: [],
        actions: [liveDeploy],
        plugins: [],
        selfJobs: [],
        deployments: [],
        skills: [],
      };
    }
    if (path.startsWith('/admin/threads/thread-live')) {
      return {
        thread: { id: 'thread-live', title: 'Live thread', permissionMode: 'manual' },
        messages: [{ id: 'mu', role: 'user', runId: 'run-live', text: 'Deploy it', created: '2026-11-20T14:59:50.000Z' }],
        runs: [{ id: 'run-live', threadId: 'thread-live', status: 'running', created: '2026-11-20T14:59:55.000Z', events: [{ type: 'thinking', data: 'Preparing approval…' }] }],
        actions: [liveDeploy],
        compactions: [],
        tokens: { input: 10, output: 5, total: 15 },
      };
    }
    return {};
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(SystemAssistantPage, {
          api,
          me: { id: 'admin-1', name: 'Admin', role: 'owner' },
          state: { projects: [], repos: [], jobs: [], connections: [], changes: [] },
          catalog: [],
          context: { page: 'assistant' },
          onJob: () => {},
          refresh: async () => {},
          initialThreadId: 'thread-live',
        })
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const liveCard = host.querySelector('article.turn-agent [data-action-id="act-live-deploy"]');
    assert.ok(liveCard, 'Live running turn should render approval card inline before assistant message finalizes');
    assert.match(liveCard!.textContent!, /Approve & Deploy/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('startRestartWatch treats non-OK proxy responses (e.g. 502) as restart downtime and clears banner on recovery', async () => {
  const dom = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { SystemAssistantPage } = await import('../src/web/admin-console.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const sha = 'a'.repeat(40);
  const deployAction: any = {
    id: 'act-proxy-deploy',
    threadId: 'thread-proxy',
    runId: 'run-proxy',
    kind: 'deploy',
    status: 'awaiting_approval',
    reason: 'Activate release behind reverse proxy',
    created: '2026-11-20T16:00:00.000Z',
    action: { kind: 'deploy', deploymentId: 'rel-proxy', sha },
    releaseSummary: { id: 'rel-proxy', sha, status: 'ready', health: 'passed' },
  };
  let status = 'awaiting_approval';

  const origFetch = globalThis.fetch;
  let healthCalls = 0;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url !== '/api/health') {
      return { ok: false, status: 404, body: null } as any;
    }
    healthCalls += 1;
    // Call 1: 502 Bad Gateway while service is restarting; Call 2+: 200 OK after restart
    return { ok: healthCalls >= 2, status: healthCalls >= 2 ? 200 : 502 } as any;
  }) as any;

  const api = async (path: string, method = 'GET') => {
    if (path.startsWith('/admin?')) {
      return {
        threads: [{ id: 'thread-proxy', title: 'Proxy test', permissionMode: 'manual' }],
        runs: [],
        actions: [{ ...deployAction, status }],
        plugins: [],
        selfJobs: [],
        deployments: [],
        skills: [],
      };
    }
    if (path.startsWith('/admin/threads/thread-proxy')) {
      return {
        thread: { id: 'thread-proxy', title: 'Proxy test', permissionMode: 'manual' },
        messages: [{ id: 'ma', role: 'assistant', runId: 'run-proxy', text: 'Ready to deploy.', created: '2026-11-20T16:00:05.000Z' }],
        runs: [{ id: 'run-proxy', threadId: 'thread-proxy', status: 'completed', events: [] }],
        actions: [{ ...deployAction, status }],
        compactions: [],
        tokens: { input: 10, output: 5, total: 15 },
      };
    }
    if (method === 'POST' && path === '/admin/actions/act-proxy-deploy/decision') {
      status = 'completed';
      return { ...deployAction, status: 'completed' };
    }
    return {};
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(SystemAssistantPage, {
          api,
          me: { id: 'admin-1', name: 'Admin', role: 'owner' },
          state: { projects: [], repos: [], jobs: [], connections: [], changes: [] },
          catalog: [],
          context: { page: 'assistant' },
          onJob: () => {},
          refresh: async () => {},
          initialThreadId: 'thread-proxy',
        })
      );
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    const approveBtn = [...host.querySelectorAll('.turn-agent [data-action-id="act-proxy-deploy"] button')]
      .find((b) => b.textContent?.includes('Approve & Deploy')) as HTMLButtonElement;
    assert.ok(approveBtn);
    await act(async () => { approveBtn.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    assert.ok(host.querySelector('.assistant-restart-banner'));

    // Wait for at least two 800ms health polls (502 -> 200) to trigger recovery & clear banner
    const deadline = Date.now() + 5000;
    while ((healthCalls < 2 || host.querySelector('.assistant-restart-banner')) && Date.now() < deadline) {
      await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    }
    assert.ok(healthCalls >= 2, `Expected >=2 health checks, got ${healthCalls}`);
    assert.equal(host.querySelector('.assistant-restart-banner'), null);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

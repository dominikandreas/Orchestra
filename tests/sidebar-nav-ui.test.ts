import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { GitPullRequest, Zap } from 'lucide-react';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

function setupDom(url = 'http://localhost/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="app-test-root"></div></body></html>', { url });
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
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true, writable: true });
  return dom;
}

test('buildPrimaryNav includes Change Requests and Automations with expected active state', async () => {
  const { buildPrimaryNav } = await import('../src/web/main.js');

  const onChangesList = buildPrimaryNav({ page: 'changes', entityId: null, project: 'all' });
  const changesItem = onChangesList.find((item) => item.id === 'changes');
  const automationsItem = onChangesList.find((item) => item.id === 'automations');
  assert.ok(changesItem, 'changes item should exist in primaryNav');
  assert.equal(changesItem.name, 'Change Requests');
  assert.equal(changesItem.icon, GitPullRequest);
  assert.equal(changesItem.active, true);
  assert.ok(automationsItem, 'automations item should exist in primaryNav');
  assert.equal(automationsItem.name, 'Automations');
  assert.equal(automationsItem.icon, Zap);
  assert.equal(automationsItem.active, false);

  const onChangeDetail = buildPrimaryNav({ page: 'changes', entityId: 'chg-1', project: 'all' });
  assert.equal(onChangeDetail.find((item) => item.id === 'changes')?.active, true);

  const onAutomations = buildPrimaryNav({ page: 'automations', entityId: null, project: 'all' });
  assert.equal(onAutomations.find((item) => item.id === 'automations')?.active, true);
  assert.equal(onAutomations.find((item) => item.id === 'changes')?.active, false);
});

test('App renders Change Requests and Automations directly, surfaces adminPending on Settings & Workspace, and removes System Assistant', async () => {
  const dom = setupDom('http://localhost/');
  dom.window.localStorage.setItem('relay.device', 'test-token');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/me')) {
      return new Response(JSON.stringify({ user: { id: 'u1', name: 'Owner', role: 'owner' } }), { status: 200 });
    }
    if (url.includes('/api/state')) {
      return new Response(
        JSON.stringify({
          revision: 1,
          projects: [{ id: 'p1', name: 'Project One' }],
          repos: [],
          changes: [],
          jobs: [],
          workflows: [],
          connections: [],
          deployments: [],
          previews: [],
          resources: [],
          agents: [],
          mcpServers: [],
          adminPendingCount: 3,
          admin: { actions: [], plugins: [] }
        }),
        { status: 200 }
      );
    }
    if (url.endsWith('/connections')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.includes('/api/workspace/projects/')) {
      return new Response(JSON.stringify({ sessions: [], scopes: [], agents: [], sandbox: { available: false } }), { status: 200 });
    }
    if (url.includes('/api/workspace/actions')) {
      return new Response(JSON.stringify({ actions: [] }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;

  const { createRoot } = await import('react-dom/client');
  const { App } = await import('../src/web/main.js');
  const host = dom.window.document.getElementById('app-test-root')!;
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(React.createElement(App));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Collapsed icon rail on studio home view
    const rail = host.querySelector('aside.sidebar-rail');
    assert.ok(rail, 'expected collapsed icon rail on desktop home view');
    assert.equal(rail.querySelector('button[aria-label="System Assistant"]'), null, 'System Assistant must be removed from rail');
    const railSettingsBtn = rail.querySelector('button[aria-label="Settings"]') as HTMLButtonElement;
    assert.ok(railSettingsBtn);
    assert.match(railSettingsBtn.title, /3 pending approval/);
    assert.ok(railSettingsBtn.querySelector('.rail-dot'), 'Settings rail button should show pending dot');

    // Expand navigation sidebar while on studio home view
    const expandBtn = rail.querySelector('button[aria-label="Expand navigation sidebar"]') as HTMLButtonElement;
    assert.ok(expandBtn);
    await act(async () => {
      expandBtn.click();
    });

    const expandedSidebar = host.querySelector('aside.sidebar:not(.sidebar-rail)');
    assert.ok(expandedSidebar, 'expected expanded sidebar');
    const expandedNavButtons = [...expandedSidebar.querySelectorAll('.sidebar-nav button.nav-item')];
    const expandedNames = expandedNavButtons.map((b) => b.textContent?.trim());
    assert.ok(expandedNames.some((n) => n?.includes('Change Requests')));
    assert.ok(expandedNames.some((n) => n?.includes('Automations')));
    assert.ok(!expandedNames.some((n) => n?.includes('System Assistant')), 'System Assistant nav item must be removed');
    assert.ok(!expandedSidebar.textContent?.includes('Legacy workspace'), 'Legacy workspace label should not exist');

    const settingsNavBtn = expandedNavButtons.find((b) => b.textContent?.includes('Settings')) as HTMLButtonElement;
    const workspaceNavBtn = expandedNavButtons.find((b) => b.textContent?.includes('Workspace')) as HTMLButtonElement;
    assert.equal(settingsNavBtn.querySelector('.nav-badge.tone-warn')?.textContent?.trim(), '3');
    assert.equal(workspaceNavBtn.querySelector('.nav-badge.tone-warn')?.textContent?.trim(), '3');

    // Clicking Settings when approvals are pending routes directly to ?tab=approvals
    await act(async () => {
      settingsNavBtn.click();
    });
    assert.equal(dom.window.location.pathname, '/settings');
    assert.equal(dom.window.location.search, '?tab=approvals');
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});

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

  const onChangesList = buildPrimaryNav({ page: 'changes', entityId: null, project: 'all', adminOpen: false });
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

  const onChangeDetail = buildPrimaryNav({ page: 'changes', entityId: 'chg-1', project: 'all', adminOpen: false });
  assert.equal(onChangeDetail.find((item) => item.id === 'changes')?.active, true);

  const onAutomations = buildPrimaryNav({ page: 'automations', entityId: null, project: 'all', adminOpen: false });
  assert.equal(onAutomations.find((item) => item.id === 'automations')?.active, true);
  assert.equal(onAutomations.find((item) => item.id === 'changes')?.active, false);

  const whenAdminOpen = buildPrimaryNav({ page: 'changes', entityId: null, project: 'all', adminOpen: true });
  assert.equal(whenAdminOpen.find((item) => item.id === 'changes')?.active, false);
  const whenAdminOpenAuto = buildPrimaryNav({ page: 'automations', entityId: null, project: 'all', adminOpen: true });
  assert.equal(whenAdminOpenAuto.find((item) => item.id === 'automations')?.active, false);
});

test('App renders Change Requests and Automations directly in icon rail and expanded sidebar without Legacy workspace submenu', async () => {
  const dom = setupDom('http://localhost/');
  dom.window.localStorage.setItem('relay.device', 'test-token');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/api/me')) {
      return new Response(JSON.stringify({ user: { id: 'u1', name: 'Tester', role: 'member' } }), { status: 200 });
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
          threads: [],
          mcpServers: [],
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/connections")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.includes("/api/workspace/projects/")) {
      return new Response(JSON.stringify({ sessions: [], scopes: [], agents: [], sandbox: { available: false } }), { status: 200 });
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
    // Flush async /api/me + /api/state promises
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Collapsed icon rail on studio home view
    const rail = host.querySelector('aside.sidebar-rail');
    assert.ok(rail, 'expected collapsed icon rail on desktop home view');
    const railChangesBtn = rail.querySelector('button[aria-label="Change Requests"]') as HTMLButtonElement | null;
    const railAutomationsBtn = rail.querySelector('button[aria-label="Automations"]') as HTMLButtonElement | null;
    assert.ok(railChangesBtn, 'Change Requests button should be directly in icon rail');
    assert.ok(railAutomationsBtn, 'Automations button should be directly in icon rail');
    assert.equal(rail.querySelector('button[title="Legacy workspace views"]'), null, 'Legacy workspace menu should be removed from icon rail');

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
    assert.ok(expandedNames.includes('Change Requests'), 'Change Requests should be in expanded sidebar nav');
    assert.ok(expandedNames.includes('Automations'), 'Automations should be in expanded sidebar nav');
    assert.equal(expandedSidebar.querySelector('button[title="Legacy workspace views"]'), null, 'Legacy workspace menu should be removed from expanded sidebar');
    assert.ok(!expandedSidebar.textContent?.includes('Legacy workspace'), 'Legacy workspace label should not exist');

    // Click Change Requests and verify active state + navigation
    const changesNavBtn = expandedNavButtons.find((b) => b.textContent?.includes('Change Requests')) as HTMLButtonElement;
    await act(async () => {
      changesNavBtn.click();
    });
    assert.equal(dom.window.location.pathname, '/changes');
    const activeAfterChanges = host.querySelector('.sidebar-nav button.nav-item.active');
    assert.ok(activeAfterChanges?.textContent?.includes('Change Requests'));

    // Click Automations and verify active state + navigation
    const automationsNavBtn = [...host.querySelectorAll('.sidebar-nav button.nav-item')].find((b) =>
      b.textContent?.includes('Automations')
    ) as HTMLButtonElement;
    await act(async () => {
      automationsNavBtn.click();
    });
    assert.equal(dom.window.location.pathname, '/automations');
    const activeAfterAutomations = host.querySelector('.sidebar-nav button.nav-item.active');
    assert.ok(activeAfterAutomations?.textContent?.includes('Automations'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});

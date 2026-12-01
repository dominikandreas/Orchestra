import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

function setupDom(url = 'http://localhost/') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true
  });
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  if (!dom.window.HTMLElement.prototype.scrollTo) {
    dom.window.HTMLElement.prototype.scrollTo = () => {};
  }
  return dom;
}

function setInputValue(dom: JSDOM, el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

function buildLargeLinkedJobs(countPerCategory = 12) {
  const now = Date.now();
  const isoAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  const jobs = Array.from({ length: countPerCategory }, (_, i) => {
    const status =
      i === 0 ? 'completed' :
      i === 1 ? 'running' :
      i === 2 ? 'failed' :
      i === 3 ? 'queued' :
      i === 4 ? 'blocked' : 'completed';
    return {
      id: `job-${i + 1}`,
      title: `Job task ${i + 1} with a very long descriptive label for truncation`,
      kind: i % 2 === 0 ? 'test' : 'build',
      status,
      updated: isoAgo(countPerCategory - i),
      error: status === 'failed' ? 'Exit code 1' : undefined
    };
  });

  const pipelines = Array.from({ length: countPerCategory }, (_, i) => {
    const status =
      i === 0 ? 'passed' :
      i === 1 ? 'running' :
      i === 2 ? 'failed' : 'passed';
    return {
      id: `pipe-${i + 1}`,
      changeId: `chg-${i + 1}`,
      stage: `stage-${i + 1}`,
      mode: 'auto',
      status,
      updated: isoAgo(20 + i)
    };
  });

  const releases = Array.from({ length: countPerCategory }, (_, i) => {
    const status =
      i === 0 ? 'ready' :
      i === 1 ? 'building' :
      i === 2 ? 'error' : 'ready';
    return {
      id: `rel-${i + 1}`,
      sha: `abc${String(i + 1).padStart(4, '0')}9999`,
      status,
      health: status === 'error' ? 'unhealthy' : 'healthy',
      updated: isoAgo(40 + i)
    };
  });

  return { jobs, pipelines, releases };
}

test('normalizeLinkedWork prioritizes active, then attention, then recent by timestamp', async () => {
  const { normalizeLinkedWork, filterLinkedWorkItems } = await import('../src/web/workspace/linked-work.js');
  const now = Date.now();
  const iso = (m: number) => new Date(now - m * 60_000).toISOString();

  const { items, counts } = normalizeLinkedWork({
    jobs: [
      { id: 'j-done-new', title: 'Done New', kind: 'test', status: 'completed', updated: iso(1) },
      { id: 'j-fail-old', title: 'Fail Old', kind: 'test', status: 'failed', updated: iso(30) },
      { id: 'j-run-old', title: 'Run Old', kind: 'test', status: 'running', updated: iso(20) }
    ],
    pipelines: [
      { id: 'p-queue-new', changeId: 'c1', stage: 'verify', status: 'queued', updated: iso(2) },
      { id: 'p-block-new', changeId: 'c2', stage: 'review', status: 'blocked', updated: iso(5) }
    ],
    releases: [
      { id: 'r-build', sha: 'deadbeef1234', status: 'building', updated: iso(10) }
    ]
  });

  assert.equal(counts.total, 6);
  assert.equal(counts.active, 3);
  assert.equal(counts.attention, 2);
  assert.deepEqual(
    items.map((i) => i.id),
    ['p-queue-new', 'r-build', 'j-run-old', 'p-block-new', 'j-fail-old', 'j-done-new']
  );

  assert.equal(filterLinkedWorkItems(items, 'active', '').length, 3);
  assert.equal(filterLinkedWorkItems(items, 'attention', '').length, 2);
  assert.equal(filterLinkedWorkItems(items, 'releases', 'deadbeef').length, 1);
});

test('ChatWorkspace linked work bar stays compact with 36 items, prioritizes active, expands into bounded drawer with filters & search', async () => {
  const dom = setupDom('http://localhost/chat/sess-1?project=p1');
  const { createRoot } = await import('react-dom/client');
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const linked36 = buildLargeLinkedJobs(12);
  const sess1 = { id: 'sess-1', projectId: 'p1', title: 'Large Linked Session', agentName: 'Orchestra', mode: 'host', status: 'idle' };
  const sess2 = { id: 'sess-2', projectId: 'p1', title: 'Other Session', agentName: 'Orchestra', mode: 'host', status: 'idle' };

  const api = async (path: string) => {
    if (path.endsWith('/connections')) return [];
    if (path === '/workspace/projects/p1') {
      return { sessions: [sess1, sess2], scopes: [], agents: [], sandbox: { available: false } };
    }
    if (path.includes('/sessions/sess-1?')) {
      return {
        session: sess1,
        turns: [{ id: 't1', status: 'completed', created: new Date().toISOString() }],
        events: [{ seq: 1, type: 'text', data: { turnId: 't1', agentName: 'Orchestra', text: 'History visible' } }],
        next: 1,
        hasMore: false,
        approvals: [],
        linkedJobs: linked36
      };
    }
    if (path.includes('/sessions/sess-2?')) {
      return {
        session: sess2,
        turns: [],
        events: [],
        next: 0,
        hasMore: false,
        approvals: [],
        linkedJobs: { jobs: [{ id: 'j-s2', title: 'Single Job', kind: 'test', status: 'completed' }], pipelines: [], releases: [] }
      };
    }
    return {};
  };

  const opened: string[] = [];
  const props = {
    api,
    projects: [{ id: 'p1', name: 'Project One' }],
    repos: [],
    connections: [{ id: 'c1', name: 'Conn', status: 'connected', models: [{ id: 'm1', name: 'M1' }] }],
    projectId: 'p1',
    sessionId: 'sess-1',
    canEdit: true,
    isAdmin: true,
    onProject: () => {},
    onSession: () => {},
    onOpenJob: (id: string) => opened.push(`job:${id}`),
    onOpenChange: (id: string) => opened.push(`change:${id}`),
    onOpenSystemSettings: () => opened.push('settings')
  };

  try {
    await act(async () => {
      root.render(React.createElement(ChatWorkspace, props));
    });

    const bar = host.querySelector('[aria-label="Linked background work"]')!;
    assert.ok(bar, 'Expected linked background work bar');
    assert.match(bar.textContent!, /36/);
    assert.match(bar.textContent!, /4 active/);
    assert.match(bar.textContent!, /4 attention/);

    // Compact initial state: drawer closed, bounded preview chips <= 6
    assert.equal(host.querySelector('#ws-linked-drawer'), null);
    const previewChips = [...bar.querySelectorAll('.ws-linked-chips .ws-linked-chip')] as HTMLButtonElement[];
    assert.equal(previewChips.length, 6);

    // Active items appear first in preview
    const previewStatuses = previewChips.map((c) => c.querySelector('.ws-status-chip')?.textContent?.trim());
    assert.deepEqual(previewStatuses.slice(0, 4), ['queued', 'running', 'running', 'building']);
    assert.ok(previewStatuses.slice(4).every((s) => ['failed', 'blocked', 'error'].includes(s || '')));

    // Truncated title span & tooltip
    const firstChip = previewChips[0];
    assert.ok(firstChip.querySelector('.ws-linked-chip-title'));
    assert.ok((firstChip.getAttribute('title') || '').length > 0);

    // Toggle expand
    const toggle = bar.querySelector('button.ws-linked-toggle') as HTMLButtonElement;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.match(toggle.textContent!, /Show all \(36\)/);

    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.match(toggle.textContent!, /Collapse/);

    const drawer = host.querySelector('#ws-linked-drawer')!;
    assert.ok(drawer, 'Expected expanded linked drawer');
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 36);

    // Filter pills
    const filterGroup = drawer.querySelector('[aria-label="Filter linked work"]')!;
    const filterBtn = (label: string) =>
      [...filterGroup.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement;

    await act(async () => { filterBtn('Active').click(); });
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 4);

    await act(async () => { filterBtn('Attention').click(); });
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 4);

    await act(async () => { filterBtn('Pipelines').click(); });
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 12);

    await act(async () => { filterBtn('Releases').click(); });
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 12);

    // Search inside Releases
    const searchInput = drawer.querySelector('input[aria-label="Search linked work"]') as HTMLInputElement;
    await act(async () => { setInputValue(dom, searchInput, 'abc0002'); });
    const releaseRows = [...drawer.querySelectorAll('.ws-linked-drawer-item')] as HTMLButtonElement[];
    assert.equal(releaseRows.length, 1);
    await act(async () => { releaseRows[0].click(); });
    assert.ok(opened.includes('settings'));

    // Empty filter state + Reset filters
    await act(async () => { setInputValue(dom, searchInput, 'no-such-item-xyz'); });
    assert.match(drawer.textContent!, /No linked work matches/);
    const resetBtn = [...drawer.querySelectorAll('button')].find((b) => b.textContent === 'Reset filters') as HTMLButtonElement;
    await act(async () => { resetBtn.click(); });
    assert.equal(drawer.querySelectorAll('.ws-linked-drawer-item').length, 36);

    // Click pipeline and job items
    await act(async () => { filterBtn('Pipelines').click(); });
    const pipeRow = drawer.querySelector('.ws-linked-drawer-item') as HTMLButtonElement;
    await act(async () => { pipeRow.click(); });
    assert.ok(opened.some((o) => o.startsWith('change:')));

    await act(async () => { filterBtn('Jobs').click(); });
    const jobRow = drawer.querySelector('.ws-linked-drawer-item') as HTMLButtonElement;
    await act(async () => { jobRow.click(); });
    assert.ok(opened.some((o) => o.startsWith('job:')));

    // Collapse drawer
    await act(async () => { toggle.click(); });
    assert.equal(host.querySelector('#ws-linked-drawer'), null);

    // Quick link opens ContextInspector Activity tab with bounded Linked work + Turns
    const inspectBtn = bar.querySelector('button[aria-label="Inspect in Activity"]') as HTMLButtonElement;
    await act(async () => { inspectBtn.click(); });
    const inspectorLinked = host.querySelector('[aria-label="Inspector linked work"]')!;
    assert.ok(inspectorLinked, 'Expected ContextInspector Linked work section');
    assert.equal(inspectorLinked.querySelectorAll('.ws-lineage-item').length, 5);
    assert.match(host.textContent!, /Turns \(1\)/);

    const inspToggle = inspectorLinked.querySelector('button.ws-linked-toggle') as HTMLButtonElement;
    assert.equal(inspToggle.getAttribute('aria-expanded'), 'false');
    await act(async () => { inspToggle.click(); });
    assert.equal(inspToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(inspectorLinked.querySelectorAll('.ws-lineage-item').length, 36);
    assert.ok(inspectorLinked.querySelector('.ws-inspector-linked-list'));

    // Switching sessions resets expanded drawer state
    await act(async () => {
      root.render(React.createElement(ChatWorkspace, { ...props, sessionId: 'sess-2' }));
    });
    assert.equal(host.querySelector('#ws-linked-drawer'), null);
    assert.equal(host.querySelector('[aria-label="Linked background work"] button.ws-linked-toggle'), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('ProjectConversation bounds 25 delegated tasks with active-first prioritization, expand/collapse, and filters', async () => {
  const dom = setupDom('http://localhost/projects/p1');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectConversation } = await import('../src/web/project-conversation.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const origFetch = globalThis.fetch;
  const now = Date.now();
  const jobs = Array.from({ length: 25 }, (_, i) => ({
    id: `delegated-${i + 1}`,
    projectId: 'p1',
    ...(i % 2 === 0 ? { workspaceSessionId: 'thr-1' } : { projectThreadId: 'thr-1' }),
    title: `Delegated task ${i + 1}`,
    kind: 'task',
    status: i === 2 ? 'running' : i === 5 ? 'failed' : 'completed',
    updated: new Date(now - (25 - i) * 60_000).toISOString()
  }));

  const navigated: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/events')) {
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: ready\ndata: {}\n\n')); } }), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
    return new Response(JSON.stringify({ thread: { id: 'thr-1' }, messages: [], runs: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }) as typeof fetch;

  const ctxValue = {
    me: { id: 'u1', name: 'Operator', role: 'owner' },
    state: {
      projects: [{ id: 'p1', name: 'P1' }],
      repos: [],
      jobs,
      changes: [],
      workflows: [],
      connections: [{ id: 'c1', name: 'OpenAI', ownerId: 'u1', status: 'connected', shared: true, projects: ['p1'] }],
      agents: [],
      users: []
    },
    catalog: [{ id: 'm1', name: 'Model 1', connectionId: 'c1' }],
    refresh: async () => {},
    project: 'p1',
    setProject: () => {},
    go: (page: string, id?: string) => navigated.push(`${page}:${id || ''}`),
    notify: () => {},
    modal: () => {},
    close: () => {},
    run: async (fn: () => Promise<any>) => { await fn(); return true; },
    isAdmin: true,
    canEdit: true,
    theme: 'dark',
    setTheme: () => {}
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: ctxValue as any },
          React.createElement(ProjectConversation, {
            projectId: 'p1',
            active: true
          })
        )
      );
    });

    const section = host.querySelector('.conversation-jobs')!;
    assert.ok(section);
    assert.match(section.textContent!, /Delegated tasks \(25\)/);
    assert.match(section.textContent!, /1 active/);
    assert.match(section.textContent!, /1 attention/);

    const stripChips = [...section.querySelectorAll('.conversation-jobs-strip .conversation-job-chip')] as HTMLButtonElement[];
    assert.equal(stripChips.length, 6);
    assert.match(stripChips[0].textContent!, /Delegated task 3/);
    assert.match(stripChips[1].textContent!, /Delegated task 6/);

    const toggle = section.querySelector('button.conversation-jobs-toggle') as HTMLButtonElement;
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(section.querySelectorAll('.conversation-jobs-list .conversation-job-chip').length, 25);

    const activeFilter = [...section.querySelectorAll('.conversation-jobs-pills button')].find((b) =>
      b.textContent?.startsWith('Active')
    ) as HTMLButtonElement;
    await act(async () => { activeFilter.click(); });
    const activeChips = [...section.querySelectorAll('.conversation-jobs-list .conversation-job-chip')] as HTMLButtonElement[];
    assert.equal(activeChips.length, 1);
    await act(async () => { activeChips[0].click(); });
    assert.deepEqual(navigated, ['sessions:delegated-3']);

    const openWsBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open in Workspace')) as HTMLButtonElement;
    assert.ok(openWsBtn, 'Open in Workspace button should render');
    await act(async () => { openWsBtn.click(); });
    assert.deepEqual(navigated, ['sessions:delegated-3', 'chat:thr-1']);

    const searchInput = section.querySelector('input[aria-label="Search delegated tasks"]') as HTMLInputElement;
    await act(async () => { setInputValue(dom, searchInput, 'none-matching'); });
    assert.match(section.textContent!, /No delegated tasks match/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('CSS layout rules strictly bound linked drawers and protect transcript shell across viewports', () => {
    const wsCss = fs.readFileSync('src/web/workspace/workspace.css', 'utf8').replace(/@import\s+['"](.+?)['"];/g, (_, rel) => fs.readFileSync(path.join('src/web/workspace', rel), 'utf8'));
  const convCss = fs.readFileSync('src/web/project-conversation.css', 'utf8');
  const pwCss = fs.readFileSync('src/web/project-workspace.css', 'utf8');

  assert.match(wsCss, /\.ws-linked-chips\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(wsCss, /\.ws-linked-drawer\s*\{[^}]*max-height:\s*min\(240px,\s*32vh\);[^}]*overflow-y:\s*auto/);
  assert.match(wsCss, /\.ws-transcript-shell\s*\{[^}]*min-height:\s*160px/);
  assert.match(wsCss, /@media\s*\(max-height:\s*640px\)[\s\S]*\.ws-linked-drawer\s*\{[^}]*max-height:\s*min\(160px,\s*26vh\)/);
  assert.match(wsCss, /@media\s*\(max-width:\s*820px\)[\s\S]*\.ws-linked-drawer\s*\{[^}]*max-height:\s*min\(200px,\s*30vh\)/);
  assert.match(wsCss, /\.ws-inspector-linked-list\s*\{[^}]*max-height:\s*280px;[^}]*overflow-y:\s*auto/);
  assert.match(convCss, /\.conversation-jobs-list\{[^}]*max-height:180px;overflow-y:auto/);
  assert.match(pwCss, /\.pw-coordinator \.conversation-jobs\{[^}]*flex-direction:column/);
});

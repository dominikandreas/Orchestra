import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React, { act } from 'react';
import { createJsdomEnv, setControlValue, type JsdomEnv } from './helpers/jsdom-react.js';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// 1. Verify pages.tsx and terminal-view.tsx load cleanly WITHOUT a .css loader hook.
const terminalViewMod = await import('../src/web/terminal-view.js');
const pagesMod = await import('../src/web/pages.js');
const { ConsolesPage, DeploymentsPage, RepositoriesPage, NewConsoleModal, ConfigureConsoleModal, CreateChangeFromConsoleModal, DeploymentTerminalModal, SearchCommandModal } = pagesMod;
const { TerminalView, chunkTerminalInput, clampTerminalDims, buildTerminalWsUrl } = terminalViewMod;

// Register CSS stub hook only after verifying CSS-free module imports above,
// so main.js / change-view.js / project-workspace.js can be imported in subsequent tests.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

function jsonResponse(body: any, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'u1', name: 'Operator', role: 'operator' },
    state: {
      projects: [{ id: 'p1', name: 'Core Platform' }],
      repos: [
        {
          id: 'r1',
          projectId: 'p1',
          name: 'web-app',
          status: 'ready',
          base: 'main',
          port: 4173,
          image: 'oven/bun:1.4.5-debian'
        }
      ],
      jobs: [],
      changes: [],
      consoles: [],
      workflows: [],
      connections: [],
      deployments: [],
      externalDeployments: [],
      agents: [],
      users: [{ id: 'u1', name: 'Operator' }]
    },
    catalog: [],
    refresh: async () => {},
    project: 'p1',
    setProject: () => {},
    go: () => {},
    notify: () => {},
    modal: () => {},
    close: () => {},
    run: async (fn: () => Promise<any>) => {
      await fn();
      return true;
    },
    isAdmin: false,
    canEdit: true,
    theme: 'dark',
    setTheme: () => {},
    ...overrides
  };
}

function createTerminalEnv(url = 'http://localhost/consoles/c1', globals: Record<string, any> = {}) {
  let resizeCallback: (() => void) | null = null;
  let disconnectCount = 0;

  class MockResizeObserver {
    constructor(cb: () => void) {
      resizeCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      disconnectCount++;
    }
  }

  const env: JsdomEnv = createJsdomEnv({
    url,
    pretendToBeVisual: true,
    globals: {
      ResizeObserver: MockResizeObserver,
      ...globals
    }
  });

  const { dom } = env;
  if (globals.WebSocket) {
    (dom.window as any).WebSocket = globals.WebSocket;
  }
  (dom.window as any).matchMedia = () => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  });
  (dom.window as any).HTMLCanvasElement.prototype.getContext = () => ({
    fillRect: () => {},
    clearRect: () => {},
    getImageData: () => ({ data: [] }),
    putImageData: () => {},
    createImageData: () => [],
    setTransform: () => {},
    drawImage: () => {},
    save: () => {},
    fillText: () => {},
    restore: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    closePath: () => {},
    stroke: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    arc: () => {},
    fill: () => {},
    measureText: () => ({ width: 8 }),
    transform: () => {},
    rect: () => {},
    clip: () => {}
  });

  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevNavigator = globalThis.navigator;
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true
  });

  return {
    env,
    triggerResize: () => resizeCallback?.(),
    getDisconnectCount: () => disconnectCount,
    close: () => {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNavigator,
        configurable: true,
        writable: true
      });
      env.close();
    }
  };
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  binaryType = 'blob';
  readyState = MockWebSocket.CONNECTING;
  sent: any[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: any) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
  }

  emitOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  emitJson(obj: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  emitBinary(text: string) {
    const buf = new TextEncoder().encode(text).buffer;
    this.onmessage?.({ data: buf });
  }

  emitError() {
    this.onerror?.({});
  }
}

test('server CSP emits origin-scoped ws/wss connect-src for validated origins and never reflects untrusted hosts', async () => {
  const { root: dir } = await createTempRoot('relay-csp-test-');
  const store = await import('../src/server/store.js');
  const { createApp } = await import('../src/server/app.js');
  const app = await createApp();
  const prevBase = process.env.ORCHESTRA_BASE_URL;
  const prevLegacyBase = process.env.RELAY_BASE_URL;

  try {
    delete process.env.ORCHESTRA_BASE_URL;
    delete process.env.RELAY_BASE_URL;

    const loopbackRes = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'localhost:4310' }
    });
    const loopbackCsp = String(loopbackRes.headers['content-security-policy'] || '');
    assert.match(loopbackCsp, /connect-src 'self' blob: ws:\/\/localhost:4310;/);

    const untrustedRes = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'evil.example.com' }
    });
    const untrustedCsp = String(untrustedRes.headers['content-security-policy'] || '');
    assert.match(untrustedCsp, /connect-src 'self' blob:;/);
    assert.ok(!untrustedCsp.includes('evil.example.com'));

    process.env.ORCHESTRA_BASE_URL = 'https://orchestra.example.com:8443';
    const configuredRes = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: 'localhost:4310' }
    });
    const configuredCsp = String(configuredRes.headers['content-security-policy'] || '');
    assert.match(configuredCsp, /connect-src 'self' blob: wss:\/\/orchestra\.example\.com:8443;/);
  } finally {
    if (prevBase === undefined) delete process.env.ORCHESTRA_BASE_URL;
    else process.env.ORCHESTRA_BASE_URL = prevBase;
    if (prevLegacyBase === undefined) delete process.env.RELAY_BASE_URL;
    else process.env.RELAY_BASE_URL = prevLegacyBase;
    await app.close();
    await cleanupTempRoot(dir, store.db);
  }
});

test('TerminalView helpers chunk large/escaped pastes <= 16 KiB, clamp dimensions, and strip query params from WS URL', () => {
  const bigAscii = 'a'.repeat(50_000);
  const chunks = chunkTerminalInput(bigAscii);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks.join(''), bigAscii);
  for (const ch of chunks) {
    const bytes = new TextEncoder().encode(JSON.stringify({ type: 'input', data: ch })).length;
    assert.ok(bytes <= 16 * 1024, `Chunk exceeded 16 KiB: ${bytes}`);
  }

  // Control characters expand 6x in JSON (\u0007); verify byte cap and surrogate pair preservation.
  const controlAndEmoji = '\x07'.repeat(4000) + '🚀'.repeat(3000);
  const escChunks = chunkTerminalInput(controlAndEmoji);
  assert.equal(escChunks.join(''), controlAndEmoji);
  for (const ch of escChunks) {
    const bytes = new TextEncoder().encode(JSON.stringify({ type: 'input', data: ch })).length;
    assert.ok(bytes <= 16 * 1024, `Escaped chunk exceeded 16 KiB: ${bytes}`);
    // No lone surrogates
    assert.equal(/\p{Cs}/u.test(ch), false);
  }

  assert.deepEqual(clampTerminalDims(5, 1), { cols: 20, rows: 5 });
  assert.deepEqual(clampTerminalDims(999, 500), { cols: 400, rows: 200 });
  assert.deepEqual(clampTerminalDims(100, 40), { cols: 100, rows: 40 });

  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = { location: { protocol: 'https:', host: 'dash.example.com:8443' } };
  try {
    assert.equal(
      buildTerminalWsUrl('/api/consoles/c1/terminal?token=secret&ticket=bad'),
      'wss://dash.example.com:8443/api/consoles/c1/terminal'
    );
  } finally {
    (globalThis as any).window = prevWindow;
  }
});

test('TerminalView handles ticket -> WS auth frame (no query secret), binary output, input, Ctrl-C, resize, exit, reconnect, and unmount without ping', async () => {
  MockWebSocket.instances = [];
  const tEnv = createTerminalEnv('http://localhost/consoles/con-1', { WebSocket: MockWebSocket });
  const { env, triggerResize, getDisconnectCount } = tEnv;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');

  const origFetch = globalThis.fetch;
  let ticketCalls = 0;
  let exitedCode: number | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    if (url === '/api/consoles/con-1/terminal-ticket' && method === 'POST') {
      ticketCalls++;
      return jsonResponse({
        ticket: `ticket-${ticketCalls}`,
        expiresAt: Date.now() + 60_000,
        wsPath: '/api/consoles/con-1/terminal'
      });
    }
    if (url === '/api/deployments/dep-1/terminal-ticket' && method === 'POST') {
      ticketCalls++;
      return jsonResponse({
        ticket: `dep-ticket-${ticketCalls}`,
        expiresAt: Date.now() + 60_000,
        wsPath: '/api/deployments/dep-1/terminal'
      });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);

  try {
    clearApiCache();
    await act(async () => {
      root.render(
        React.createElement(TerminalView, {
          targetKind: 'console',
          targetId: 'con-1',
          targetStatus: 'running',
          onExit: (code: number) => {
            exitedCode = code;
          }
        })
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(ticketCalls, 1);
    assert.equal(MockWebSocket.instances.length, 1);
    const ws1 = MockWebSocket.instances[0];
    assert.equal(ws1.url, 'ws://localhost/api/consoles/con-1/terminal');
    assert.equal(ws1.url.includes('token='), false);
    assert.equal(ws1.url.includes('ticket='), false);
    assert.equal(ws1.binaryType, 'arraybuffer');
    assert.match(host.textContent!, /Connecting…/);

    await act(async () => {
      ws1.emitOpen();
    });
    assert.equal(ws1.sent.length, 1);
    const authFrame = JSON.parse(ws1.sent[0]);
    assert.equal(authFrame.type, 'auth');
    assert.equal(authFrame.ticket, 'ticket-1');
    assert.ok(authFrame.cols >= 20 && authFrame.cols <= 400);
    assert.ok(authFrame.rows >= 5 && authFrame.rows <= 200);

    await act(async () => {
      ws1.emitJson({ type: 'ready', cols: authFrame.cols, rows: authFrame.rows });
    });
    assert.match(host.textContent!, /Connected/);

    // Binary output frame writes to xterm
    await act(async () => {
      ws1.emitBinary('PTY_OUTPUT_LINE\r\n');
      await new Promise((r) => setTimeout(r, 20));
    });

    // Large paste on xterm textarea triggers chunked { type: 'input', data } JSON frames
    const xtermTextarea = host.querySelector('textarea.xterm-helper-textarea') as HTMLTextAreaElement;
    assert.ok(xtermTextarea, 'Expected xterm helper textarea');
    await act(async () => {
      const largePaste = 'X'.repeat(36_000);
      xtermTextarea.value = largePaste;
      xtermTextarea.dispatchEvent(new env.dom.window.InputEvent('input', { bubbles: true, data: largePaste, inputType: 'insertText' }));
      await new Promise((r) => setTimeout(r, 20));
    });
    const inputFrames = ws1.sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'input');
    assert.ok(inputFrames.length >= 3, `Expected large paste to split into >= 3 chunks, got ${inputFrames.length}`);
    assert.equal(inputFrames.map((f) => f.data).join(''), 'X'.repeat(36_000));
    for (const raw of ws1.sent) {
      assert.ok(new TextEncoder().encode(raw).length <= 16 * 1024);
    }

    // Ctrl-C shortcut sends \x03
    const ctrlCBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Ctrl-C')
    ) as HTMLButtonElement;
    assert.ok(ctrlCBtn);
    assert.equal(ctrlCBtn.disabled, false);
    await act(async () => {
      ctrlCBtn.click();
    });
    assert.deepEqual(JSON.parse(ws1.sent.at(-1)), { type: 'input', data: '\x03' });

    // ResizeObserver runs cleanly without throwing
    await act(async () => {
      triggerResize();
    });

    // Error frame displays error banner
    await act(async () => {
      ws1.emitJson({ type: 'error', message: 'Transient stream warning' });
    });
    assert.match(host.textContent!, /Transient stream warning/);

    // Exit frame updates status pill and triggers onExit
    await act(async () => {
      ws1.emitJson({ type: 'exit', code: 7 });
    });
    assert.equal(exitedCode, 7);
    assert.match(host.textContent!, /Exited \(code 7\)/);

    // Clear button works cleanly
    const clearBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Clear')
    ) as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });

    // Reconnect fetches a fresh ticket and opens a new WebSocket
    const reconnectBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Reconnect')
    ) as HTMLButtonElement;
    await act(async () => {
      reconnectBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(ticketCalls, 2);
    assert.equal(MockWebSocket.instances.length, 2);
    const ws2 = MockWebSocket.instances[1];
    await act(async () => {
      ws2.emitOpen();
      ws2.emitJson({ type: 'ready', cols: 80, rows: 24 });
    });
    assert.match(host.textContent!, /Connected/);

    // No automatic ping frames emitted
    for (const frame of [...ws1.sent, ...ws2.sent]) {
      assert.notEqual(JSON.parse(frame).type, 'ping');
    }

    // Stopped target does not request a ticket
    await act(async () => {
      root.render(
        React.createElement(TerminalView, {
          targetKind: 'deployment',
          targetId: 'dep-1',
          targetStatus: 'stopped'
        })
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(ticketCalls, 2);
    assert.match(host.textContent!, /Disconnected/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    assert.ok(getDisconnectCount() >= 1);
    globalThis.fetch = origFetch;
    tEnv.close();
  }
});

test('ConsolesPage blocks viewers without calling /api/consoles, renders list & detail with image/imageId/diff/create-change', async () => {
  const tEnv = createTerminalEnv('http://localhost/consoles', { WebSocket: MockWebSocket });
  const { env } = tEnv;
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache, emitInvalidate } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');

  const origFetch = globalThis.fetch;
  const origOpen = dom.window.open;
  const openedUrls: string[] = [];
  (dom.window as any).open = (url: string) => {
    openedUrls.push(url);
    return null;
  };
  (globalThis as any).window.open = (dom.window as any).open;

  const calls: Array<{ url: string; method: string; body?: any }> = [];
  let currentConsole: any = {
    id: 'con-1',
    projectId: 'p1',
    repoId: 'r1',
    changeId: 'chg-1',
    jobId: 'job-1',
    lastCreatedChangeId: 'chg-2',
    branch: 'feat/demo',
    sha: 'abcdef1234567890abcdef1234567890abcdef12',
    customName: 'Debug UI',
    name: 'relay-console-con-1',
    path: '/tmp/worktrees/console-con-1',
    image: 'custom/dev:latest',
    imageId: 'sha256:deadbeef1234567890',
    networkMode: 'bridge',
    publishPort: 4173,
    port: 49201,
    lifetimeMinutes: 60,
    status: 'running',
    created: '2026-12-09T10:00:00Z',
    lastUsed: Date.now()
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url === '/api/consoles/con-1' && method === 'GET') return jsonResponse(currentConsole);
    if (url === '/api/consoles/con-1/preview-link' && method === 'POST') {
      return jsonResponse({ url: 'http://c-abc.localhost:4311/__orchestra/open#tok' });
    }
    if (url === '/api/consoles/con-1/terminal-ticket' && method === 'POST') {
      return jsonResponse({ ticket: 't-detail', expiresAt: Date.now() + 60_000, wsPath: '/api/consoles/con-1/terminal' });
    }
    if (url === '/api/consoles/con-1/stop' && method === 'POST') {
      currentConsole = { ...currentConsole, status: 'stopped', port: null };
      return jsonResponse(currentConsole);
    }
    if (url === '/api/consoles/con-1/restart' && method === 'POST') {
      currentConsole = { ...currentConsole, status: 'running', port: 49202 };
      return jsonResponse({ ok: true, console: currentConsole });
    }
    if (url.startsWith('/api/consoles/con-1/files')) {
      return jsonResponse({
        baseSha: currentConsole.sha,
        headSha: currentConsole.sha,
        files: [
          { path: 'src/app.ts', status: 'M', additions: 3, deletions: 1, binary: false, hidden: false, hiddenReason: null }
        ],
        untracked: ['notes.txt'],
        counts: { total: 2, hidden: 1, visible: 1, matching: 1, returned: 1 },
        offset: 0,
        limit: 100,
        hasMore: true
      });
    }
    if (url.startsWith('/api/consoles/con-1/file?')) {
      return jsonResponse({
        baseSha: currentConsole.sha,
        headSha: currentConsole.sha,
        file: { path: 'src/app.ts', status: 'M', additions: 3, deletions: 1, binary: false, hidden: false },
        patch: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n',
        hunks: []
      });
    }
    if (url === '/api/consoles/cleanup' && method === 'POST') {
      return jsonResponse({ ok: true, count: 1, removed: 1 });
    }
    if (url === '/api/consoles/con-stopped' && method === 'DELETE') {
      return jsonResponse({ ok: true, id: 'con-stopped' });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);
  const openedModals: any[] = [];
  const navigated: Array<{ page: string; id: string | null }> = [];

  try {
    clearApiCache();

    // 1. Viewer blocked on list AND detail without calling /api/consoles
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ canEdit: false, me: { id: 'v1', name: 'Viewer', role: 'viewer' } }) },
          React.createElement(ConsolesPage, { consoleId: 'con-1' })
        )
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.match(host.textContent!, /Operator permissions required/);
    assert.equal(calls.filter((c) => c.url.includes('/api/consoles')).length, 0);

    // 2. List view renders project consoles, Clear stopped, Open preview, Delete confirm
    const consolesList = [
      currentConsole,
      {
        id: 'con-stopped',
        projectId: 'p1',
        repoId: 'r1',
        branch: 'main',
        sha: '1111111111111111111111111111111111111111',
        image: 'oven/bun:1.4.5-debian',
        networkMode: 'none',
        publishPort: null,
        port: null,
        lifetimeMinutes: 30,
        status: 'stopped',
        created: '2026-12-08T10:00:00Z'
      }
    ];
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (node: any) => openedModals.push(node),
              go: (page: string, id: string | null = null) => navigated.push({ page, id }),
              state: {
                ...makeWorkspaceValue().state,
                consoles: consolesList
              }
            })
          },
          React.createElement(ConsolesPage)
        )
      );
    });

    assert.match(host.textContent!, /Debug UI/);
    assert.match(host.textContent!, /1h idle/);
    assert.match(host.textContent!, /offline/);
    assert.match(host.textContent!, /Clear stopped \(1\)/);

    const previewBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open preview')
    ) as HTMLButtonElement;
    assert.ok(previewBtn);
    await act(async () => {
      previewBtn.click();
    });
    assert.deepEqual(openedUrls, ['http://c-abc.localhost:4311/__orchestra/open#tok']);

    // List tabs (Active / Stopped) & search filter
    const stoppedTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('Stopped')
    ) as HTMLButtonElement;
    await act(async () => {
      stoppedTab.click();
    });
    assert.equal(host.textContent!.includes('Debug UI'), false);
    assert.match(host.textContent!, /offline/);

    const allTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('All')
    ) as HTMLButtonElement;
    await act(async () => {
      allTab.click();
    });
    const searchInput = host.querySelector('input[placeholder="Filter consoles…"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, searchInput, 'Debug');
    });
    assert.match(host.textContent!, /Debug UI/);
    assert.equal(host.textContent!.includes('offline'), false);
    await act(async () => {
      setControlValue(dom, searchInput, '');
    });

    // Clear stopped opens Confirm modal; Delete opens Confirm modal
    const clearStoppedBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Clear stopped (1)')
    ) as HTMLButtonElement;
    await act(async () => {
      clearStoppedBtn.click();
    });
    assert.equal(openedModals.length, 1);

    const deleteBtns = host.querySelectorAll('button[title="Delete console"]');
    assert.equal(deleteBtns.length, 2);
    await act(async () => {
      (deleteBtns[1] as HTMLButtonElement).click();
    });
    assert.equal(openedModals.length, 2);

    // 3. Detail view renders resolved image + imageId, origin links, terminal & changes (both running and stopped)
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (node: any) => openedModals.push(node),
              go: (page: string, id: string | null = null) => navigated.push({ page, id }),
              state: {
                ...makeWorkspaceValue().state,
                changes: [
                  { id: 'chg-1', repoId: 'r1', title: 'Origin CR' },
                  { id: 'chg-2', repoId: 'r1', title: 'Created CR' }
                ],
                jobs: [{ id: 'job-1', repoId: 'r1', title: 'Origin Task' }],
                consoles: consolesList
              }
            })
          },
          React.createElement(ConsolesPage, { consoleId: 'con-1' })
        )
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.match(host.textContent!, /custom\/dev:latest/);
    assert.match(host.textContent!, /sha256:deadbeef1234567890/);
    assert.match(host.textContent!, /Change: Origin CR/);
    assert.match(host.textContent!, /Task: Origin Task/);
    assert.match(host.textContent!, /Created CR: Created CR/);
    assert.match(host.textContent!, /:49201/);

    // Switch to Changes tab and inspect diff + pagination + Create change request CTA
    const changesTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('Changes')
    ) as HTMLButtonElement;
    await act(async () => {
      changesTab.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /src\/app\.ts/);
    assert.match(host.textContent!, /\+new/);
    assert.ok(
      [...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Next')),
      'Expected pagination Next button when hasMore=true'
    );

    const createCrBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Create change request')
    ) as HTMLButtonElement;
    assert.ok(createCrBtn);
    await act(async () => {
      createCrBtn.click();
    });
    assert.equal(openedModals.at(-1).type, CreateChangeFromConsoleModal);

    // Stop console via header Stop button and verify stopped terminal placeholder + diff still works
    const termTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('Terminal')
    ) as HTMLButtonElement;
    await act(async () => {
      termTab.click();
    });
    const stopBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === 'Stop'
    ) as HTMLButtonElement;
    await act(async () => {
      stopBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /Console is stopped/);
    assert.ok(
      [...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Restart console'))
    );

    // Verify working-tree diff also loads cleanly while stopped
    await act(async () => {
      const chgTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
        b.textContent?.includes('Changes')
      ) as HTMLButtonElement;
      chgTab.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    assert.match(host.textContent!, /src\/app\.ts/);

    // Invalidation event triggers detail reload
    const detailCallsBefore = calls.filter((c) => c.url === '/api/consoles/con-1' && c.method === 'GET').length;
    await act(async () => {
      emitInvalidate({ kinds: ['consoles'], ids: ['con-1'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    const detailCallsAfter = calls.filter((c) => c.url === '/api/consoles/con-1' && c.method === 'GET').length;
    assert.ok(detailCallsAfter > detailCallsBefore);
  } finally {
    dom.window.open = origOpen;
    globalThis.fetch = origFetch;
    await act(async () => {
      root.unmount();
    });
    tEnv.close();
  }
});

test('NewConsoleModal, ConfigureConsoleModal, and CreateChangeFromConsoleModal enforce change/job parity, offline port nulling, and navigation', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/consoles' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');

  const origFetch = globalThis.fetch;
  const posts: Array<{ url: string; method: string; body: any }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    posts.push({ url, method, body });
    if (url.endsWith('/inspect')) {
      return jsonResponse({ branches: ['main', 'release'] });
    }
    if (url === '/api/consoles' && method === 'POST') {
      return jsonResponse({ ok: true, console: { id: 'con-created', status: 'running' } });
    }
    if (url === '/api/consoles/con-1' && method === 'PATCH') {
      return jsonResponse({ id: 'con-1', customName: body.customName, lifetimeMinutes: body.lifetimeMinutes });
    }
    if (url === '/api/consoles/con-1/create-change' && method === 'POST') {
      return jsonResponse({ ok: true, change: { id: 'chg-created' }, console: { id: 'con-1' } });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);
  const navigated: Array<{ page: string; id: string | null }> = [];

  try {
    clearApiCache();

    // 1. Job-pinned NewConsoleModal surfaces job.image / job.imageId and networkMode='none' clears publishPort
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              go: (page: string, id: string | null = null) => navigated.push({ page, id }),
              state: {
                ...makeWorkspaceValue().state,
                jobs: [
                  {
                    id: 'job-9',
                    repoId: 'r1',
                    title: 'Fix flaky test',
                    sourceBranch: 'fix/flake',
                    sourceSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                    image: 'custom/task:2',
                    imageId: 'sha256:9988776655443322'
                  }
                ]
              }
            })
          },
          React.createElement(NewConsoleModal, {
            defaultRepoId: 'r1',
            defaultJobId: 'job-9',
            defaultBranch: 'fix/flake',
            defaultSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            onClose: () => {}
          })
        )
      );
    });

    assert.match(host.textContent!, /Pinned Task Run/);
    assert.match(host.textContent!, /custom\/task:2/);
    assert.match(host.textContent!, /sha256:998877665544/);

    const portInput = host.querySelector('input[aria-label="Preview port"]') as HTMLInputElement;
    const portToggle = host.querySelector('input[aria-label="Expose preview port"]') as HTMLInputElement;
    assert.equal(portInput.value, '4173');
    assert.equal(portToggle.checked, true);

    const netSel = host.querySelector('select[aria-label="Network mode"]') as HTMLSelectElement;
    await act(async () => {
      setControlValue(dom, netSel, 'none', 'change');
    });
    assert.equal(portToggle.disabled, true);
    assert.equal(portToggle.checked, false);
    assert.equal(portInput.disabled, true);
    assert.equal(portInput.value, '');

    const startBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Start console')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });

    const createCall = posts.find((p) => p.url === '/api/consoles' && p.method === 'POST')!;
    assert.deepEqual(createCall.body, {
      repoId: 'r1',
      jobId: 'job-9',
      networkMode: 'none',
      publishPort: null,
      lifetimeMinutes: 60
    });
    assert.deepEqual(navigated, [{ page: 'consoles', id: 'con-created' }] as Array<{ page: string; id: string | null }>);

    // 2. ConfigureConsoleModal submits PATCH /api/consoles/:id
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(ConfigureConsoleModal, {
            consoleItem: {
              id: 'con-1',
              repoId: 'r1',
              status: 'running',
              branch: 'main',
              name: 'relay-console-con-1',
              image: 'oven/bun:1.4.5-debian',
              path: '/tmp/wt',
              lifetimeMinutes: 60,
              created: '2026-12-09T10:00:00Z'
            },
            onClose: () => {}
          })
        )
      );
    });
    const labelInput = host.querySelector('input[aria-label="Custom label"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, labelInput, 'Renamed Console', 'both');
    });
    const saveBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save changes')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    const patchCall = posts.find((p) => p.url === '/api/consoles/con-1' && p.method === 'PATCH')!;
    assert.deepEqual(patchCall.body, { customName: 'Renamed Console', lifetimeMinutes: 60 });

    // 3. CreateChangeFromConsoleModal submits POST /api/consoles/:id/create-change and navigates to /changes/:id
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              go: (page: string, id: string | null = null) => navigated.push({ page, id })
            })
          },
          React.createElement(CreateChangeFromConsoleModal, {
            consoleItem: { id: 'con-1', repoId: 'r1', branch: 'feat/demo', customName: 'My Fix' },
            onClose: () => {}
          })
        )
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    const submitCrBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Create change request')
    ) as HTMLButtonElement;
    await act(async () => {
      submitCrBtn.click();
    });
    const crCall = posts.find((p) => p.url === '/api/consoles/con-1/create-change')!;
    assert.deepEqual(crCall.body, { title: 'My Fix', target: 'main' });
    assert.deepEqual(navigated.at(-1), { page: 'changes', id: 'chg-created' });
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => {
      root.unmount();
    });
    env.close();
  }
});

test('Entry points in ChangeView, SessionView, ProjectWorkspace, RepositoriesPage, SearchCommandModal, and DeploymentsPage v2 Shell work and respect viewer hiding', async () => {
  const tEnv = createTerminalEnv('http://localhost/changes/chg-1', { WebSocket: MockWebSocket });
  const { env } = tEnv;
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ChangeView } = await import('../src/web/change-view.js');
  const { SessionView } = await import('../src/web/session-view.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/changes/chg-1?')) {
      return jsonResponse({
        id: 'chg-1',
        repoId: 'r1',
        projectId: 'p1',
        title: 'Add console integration',
        status: 'open',
        source: 'feat/console',
        target: 'main',
        sourceSha: '1234567890abcdef1234567890abcdef12345678',
        targetSha: 'fedcba0987654321fedcba0987654321fedcba09',
        created: '2026-12-09T10:00:00Z',
        comments: [],
        reviews: [],
        checks: []
      });
    }
    if (url.startsWith('/api/jobs/job-1?')) {
      return jsonResponse({
        id: 'job-1',
        repoId: 'r1',
        projectId: 'p1',
        kind: 'implement',
        title: 'Implement feature',
        status: 'completed',
        sourceBranch: 'feat/job',
        sourceSha: 'abcdef1234567890abcdef1234567890abcdef12',
        image: 'custom/runner:v3',
        imageId: 'sha256:cafebabe12345678',
        created: '2026-12-09T10:00:00Z',
        events: [],
        maxSeq: 0
      });
    }
    if (url.includes('/events')) {
      return new Response('event: ready\ndata: {}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
    if (url.startsWith('/api/workspace/projects/p1')) {
      return jsonResponse({ sessions: [], scopes: [], agents: [] });
    }
    if (url.includes('/knowledge?includeContent=false')) {
      return jsonResponse({ files: [] });
    }
    if (url.includes('/terminal-ticket')) {
      return jsonResponse({ ticket: 'dep-t1', expiresAt: Date.now() + 60_000, wsPath: '/api/deployments/dep-run/terminal' });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);
  const openedModals: any[] = [];
  const navigated: Array<{ page: string; id: string | null }> = [];
  const linkedConsole = {
    id: 'con-linked',
    projectId: 'p1',
    repoId: 'r1',
    changeId: 'chg-1',
    customName: 'CR Debug',
    branch: 'feat/console',
    status: 'running'
  };

  try {
    clearApiCache();

    // 1. ChangeView: Open console button + quick link chip
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (n: any) => openedModals.push(n),
              go: (page: string, id: string | null = null) => navigated.push({ page, id }),
              state: { ...makeWorkspaceValue().state, consoles: [linkedConsole] }
            })
          },
          React.createElement(ChangeView, {
            id: 'chg-1',
            onStartJob: () => {},
            onTriggerReload: () => {},
            reloading: false
          })
        )
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const changeConsoleBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open console')
    ) as HTMLButtonElement;
    assert.ok(changeConsoleBtn);
    await act(async () => {
      changeConsoleBtn.click();
    });
    assert.equal(openedModals.at(-1).type, NewConsoleModal);
    assert.equal(openedModals.at(-1).props.defaultChangeId, 'chg-1');
    assert.equal(openedModals.at(-1).props.defaultBranch, 'feat/console');

    const linkedChip = [...host.querySelectorAll('button.lineage-chip')].find((b) =>
      b.textContent?.includes('CR Debug')
    ) as HTMLButtonElement;
    assert.ok(linkedChip);
    await act(async () => {
      linkedChip.click();
    });
    assert.deepEqual(navigated.at(-1), { page: 'consoles', id: 'con-linked' });

    // 2. SessionView: Open console button + image/imageId metadata
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (n: any) => openedModals.push(n)
            })
          },
          React.createElement(SessionView, { id: 'job-1' })
        )
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /custom\/runner:v3/);
    assert.match(host.textContent!, /sha256:/);
    const sessionConsoleBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open console')
    ) as HTMLButtonElement;
    assert.ok(sessionConsoleBtn);
    await act(async () => {
      sessionConsoleBtn.click();
    });
    assert.equal(openedModals.at(-1).type, NewConsoleModal);
    assert.equal(openedModals.at(-1).props.defaultJobId, 'job-1');
    assert.equal(openedModals.at(-1).props.defaultBranch, 'feat/job');

    // 3. ProjectWorkspace: Open console header button + Consoles summary card
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (n: any) => openedModals.push(n),
              go: (page: string, id: string | null = null) => navigated.push({ page, id }),
              state: { ...makeWorkspaceValue().state, consoles: [linkedConsole] }
            })
          },
          React.createElement(ProjectWorkspace, { projectIdOverride: 'p1' })
        )
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(
      [...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Open console'))
    );
    assert.match(host.textContent!, /Consoles1/);
    assert.match(host.textContent!, /CR Debug/);

    // 4. RepositoriesPage: Console button alongside Deploy for canEdit, hidden for viewer
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ modal: (n: any) => openedModals.push(n) }) },
          React.createElement(RepositoriesPage, {
            onNewRepo: () => {},
            onConfigureRepo: () => {},
            onStartJob: () => {}
          })
        )
      );
    });
    const repoConsoleBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Console'
    ) as HTMLButtonElement;
    assert.ok(repoConsoleBtn);
    await act(async () => {
      repoConsoleBtn.click();
    });
    assert.equal(openedModals.at(-1).type, NewConsoleModal);
    assert.equal(openedModals.at(-1).props.defaultRepoId, 'r1');

    // 4b. RepositoriesSection (project-scopes.tsx): Console button alongside Deploy for canEdit, hidden for viewer
    const { RepositoriesSection } = await import('../src/web/project-scopes.js');
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ modal: (n: any) => openedModals.push(n) }) },
          React.createElement(RepositoriesSection, {
            repos: makeWorkspaceValue().state.repos,
            changes: [],
            onBrowseRepo: () => {}
          })
        )
      );
    });
    const scopeConsoleBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Console'
    ) as HTMLButtonElement;
    assert.ok(scopeConsoleBtn);
    await act(async () => {
      scopeConsoleBtn.click();
    });
    assert.equal(openedModals.at(-1).type, NewConsoleModal);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ canEdit: false }) },
          React.createElement(RepositoriesSection, {
            repos: makeWorkspaceValue().state.repos,
            changes: [],
            onBrowseRepo: () => {}
          })
        )
      );
    });
    assert.equal(
      [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Console').length,
      0
    );

    // 5. SearchCommandModal: console commands & quick-jumps for editors, hidden for viewers
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...makeWorkspaceValue().state, consoles: [linkedConsole] },
              go: (page: string, id: string | null = null) => navigated.push({ page, id })
            })
          },
          React.createElement(SearchCommandModal, {
            onClose: () => {},
            onNewSession: () => {},
            onNewAgent: () => {},
            onNewWorkflow: () => {},
            onNewDeployment: () => {},
            onNewConsole: () => {},
            onNewRepo: () => {}
          })
        )
      );
    });
    const combo = host.querySelector('[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, combo, 'console');
    });
    assert.match(host.textContent!, /New console/);
    assert.match(host.textContent!, /Go to Consoles/);
    assert.match(host.textContent!, /CR Debug/);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              canEdit: false,
              state: { ...makeWorkspaceValue().state, consoles: [linkedConsole] }
            })
          },
          React.createElement(SearchCommandModal, {
            onClose: () => {},
            onNewSession: () => {},
            onNewAgent: () => {},
            onNewWorkflow: () => {},
            onNewDeployment: () => {},
            onNewConsole: () => {},
            onNewRepo: () => {}
          })
        )
      );
    });
    assert.equal(host.textContent!.includes('New console'), false);
    assert.equal(host.textContent!.includes('Go to Consoles'), false);
    assert.equal(host.textContent!.includes('CR Debug'), false);

    // 6. DeploymentsPage v2 Shell button (running + canEdit only, preserving Container logs) & DeploymentTerminalModal warning banner
    const runningDep = {
      id: 'dep-run',
      repoId: 'r1',
      projectId: 'p1',
      status: 'running',
      branch: 'main',
      port: 4173,
      created: '2026-12-09T10:00:00Z'
    };
    const stoppedDep = {
      id: 'dep-stop',
      repoId: 'r1',
      projectId: 'p1',
      status: 'stopped',
      branch: 'main',
      created: '2026-12-08T10:00:00Z'
    };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (n: any) => openedModals.push(n),
              state: { ...makeWorkspaceValue().state, deployments: [runningDep, stoppedDep] }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });
    const shellBtns = [...host.querySelectorAll('button')].filter(
      (b) => b.textContent?.trim() === 'Shell'
    ) as HTMLButtonElement[];
    assert.equal(shellBtns.length, 1, 'Only running deployment should expose Shell button');
    assert.equal(host.querySelectorAll('button[title="Container logs"]').length, 2);

    await act(async () => {
      shellBtns[0].click();
    });
    assert.equal(openedModals.at(-1).type, DeploymentTerminalModal);

    // Viewer cannot see Shell button
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              canEdit: false,
              state: { ...makeWorkspaceValue().state, deployments: [runningDep] }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });
    assert.equal(
      [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Shell').length,
      0
    );

    // DeploymentTerminalModal displays warning banner + TerminalView(targetKind="deployment")
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ state: { ...makeWorkspaceValue().state, deployments: [runningDep] } }) },
          React.createElement(DeploymentTerminalModal, {
            deployment: runningDep,
            repoName: 'web-app',
            onClose: () => {}
          })
        )
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.match(host.textContent!, /Live deployment container/);
    assert.match(host.textContent!, /ephemeral and may reset/);
    assert.ok(MockWebSocket.instances.some((ws) => ws.url === 'ws://localhost/api/deployments/dep-run/terminal'));
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => {
      root.unmount();
    });
    tEnv.close();
  }
});

test('App routes /consoles/:id with workspace-main-fill class and Console document title', async () => {
  const { mountWithJsdom } = await import('./helpers/jsdom-react.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { App } = await import('../src/web/main.js');
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/stream')) return new Response('Not found', { status: 404 });
    if (url.endsWith('/api/me')) {
      return jsonResponse({ user: { id: 'u1', name: 'Owner', role: 'owner' } });
    }
    if (url.includes('/api/state')) {
      return jsonResponse({
        revision: 1,
        projects: [{ id: 'p1', name: 'Proj' }],
        repos: [{ id: 'r1', projectId: 'p1', name: 'app', status: 'ready' }],
        changes: [],
        jobs: [],
        workflows: [],
        workspaceSessions: [],
        connections: [],
        deployments: [],
        previews: [],
        consoles: [{ id: 'con-fill', projectId: 'p1', repoId: 'r1', status: 'stopped', branch: 'main' }],
        resources: [],
        agents: [],
        mcpServers: []
      });
    }
    if (url === '/api/consoles/con-fill') {
      return jsonResponse({
        id: 'con-fill',
        projectId: 'p1',
        repoId: 'r1',
        status: 'stopped',
        branch: 'main',
        sha: '1111111111111111111111111111111111111111',
        image: 'oven/bun:1.4.5-debian',
        networkMode: 'bridge',
        lifetimeMinutes: 60
      });
    }
    return jsonResponse([]);
  }) as typeof fetch;

  clearApiCache();
  const ctx = await mountWithJsdom(() => React.createElement(App), {
    url: 'http://localhost/consoles/con-fill',
    rootId: 'consoles-app-root',
    innerWidth: 1280,
    beforeRender: ({ dom }) => {
      dom.window.localStorage.setItem('relay.device', 'test-token');
    }
  });

  try {
    await ctx.wait(40);
    const mainEl = ctx.host.querySelector('main.workspace-main');
    assert.ok(mainEl);
    assert.ok(mainEl.classList.contains('workspace-main-fill'));
    assert.equal(ctx.dom.window.document.title, 'Console');
  } finally {
    globalThis.fetch = origFetch;
    await ctx.unmount();
  }
});


test('ConsolesPage & NewConsoleModal handle non-admin cleanup across projects, running restart terminal reattach, refresh diff patch reload, reload error banner, and branch preservation', async () => {
  MockWebSocket.instances = [];
  const tEnv = createTerminalEnv('http://localhost/consoles', { WebSocket: MockWebSocket });
  const { env } = tEnv;
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache, emitInvalidate } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');

  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  let patchVersion = 1;
  let detailShouldFail = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    if (url === '/api/consoles/cleanup' && method === 'POST') {
      return jsonResponse({ ok: true, count: 1, removed: 1 });
    }
    if (url === '/api/consoles/con-1' && method === 'GET') {
      if (detailShouldFail) return jsonResponse({ error: 'Console not found' }, 404);
      return jsonResponse({
        id: 'con-1',
        projectId: 'p1',
        repoId: 'r1',
        branch: 'main',
        sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        image: 'oven/bun:1.4.5-debian',
        networkMode: 'bridge',
        lifetimeMinutes: 60,
        status: 'running'
      });
    }
    if (url === '/api/consoles/con-1/restart' && method === 'POST') {
      return jsonResponse({
        ok: true,
        console: {
          id: 'con-1',
          projectId: 'p1',
          repoId: 'r1',
          branch: 'main',
          sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          image: 'oven/bun:1.4.5-debian',
          networkMode: 'bridge',
          lifetimeMinutes: 60,
          status: 'running'
        }
      });
    }
    if (url === '/api/consoles/con-1/terminal-ticket' && method === 'POST') {
      return jsonResponse({ ticket: 't-reattach', expiresAt: Date.now() + 60_000, wsPath: '/api/consoles/con-1/terminal' });
    }
    if (url.startsWith('/api/consoles/con-1/files')) {
      return jsonResponse({
        baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        files: [{ path: 'src/app.ts', status: 'M', additions: 1, deletions: 1, binary: false, hidden: false }],
        untracked: [],
        counts: { total: 1, hidden: 0, visible: 1, matching: 1, returned: 1 },
        offset: 0,
        limit: 100,
        hasMore: false
      });
    }
    if (url.startsWith('/api/consoles/con-1/file?')) {
      return jsonResponse({
        baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        file: { path: 'src/app.ts', status: 'M', additions: 1, deletions: 1, binary: false, hidden: false },
        patch: `--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+v${patchVersion}\n`
      });
    }
    if (url.endsWith('/inspect')) {
      return jsonResponse({ branches: ['main', 'release'] });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);
  const openedModals: any[] = [];

  try {
    clearApiCache();

    // 1. Non-admin operator with project='all' scopes cleanup per project
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: false,
              project: 'all',
              modal: (n: any) => openedModals.push(n),
              state: {
                ...makeWorkspaceValue().state,
                consoles: [
                  { id: 'cs-1', projectId: 'p1', repoId: 'r1', status: 'stopped', branch: 'main' },
                  { id: 'cs-2', projectId: 'p2', repoId: 'r1', status: 'failed', branch: 'main' }
                ]
              }
            })
          },
          React.createElement(ConsolesPage)
        )
      );
    });
    const clearBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Clear stopped (2)')
    ) as HTMLButtonElement;
    assert.ok(clearBtn);
    await act(async () => {
      clearBtn.click();
    });
    const confirmModal = openedModals.at(-1);
    assert.ok(confirmModal?.props?.onConfirm);
    await act(async () => {
      await confirmModal.props.onConfirm();
    });
    const cleanupCalls = calls.filter((c) => c.url === '/api/consoles/cleanup');
    assert.deepEqual(
      cleanupCalls.map((c) => c.body),
      [{ projectId: 'p1' }, { projectId: 'p2' }]
    );

    // 2. ConsoleDetail running Restart remounts TerminalView, Refresh diff reloads /file even with identical headSha, and 404 on reload renders ErrorNote
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ modal: (n: any) => openedModals.push(n) }) },
          React.createElement(ConsolesPage, { consoleId: 'con-1' })
        )
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    const ticketsBeforeRestart = calls.filter((c) => c.url === '/api/consoles/con-1/terminal-ticket').length;
    assert.equal(ticketsBeforeRestart, 1);

    const restartBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === 'Restart'
    ) as HTMLButtonElement;
    assert.ok(restartBtn);
    await act(async () => {
      restartBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    const ticketsAfterRestart = calls.filter((c) => c.url === '/api/consoles/con-1/terminal-ticket').length;
    assert.equal(ticketsAfterRestart, 2);

    const changesTab = [...host.querySelectorAll('nav.tabs button')].find((b) =>
      b.textContent?.includes('Changes')
    ) as HTMLButtonElement;
    await act(async () => {
      changesTab.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /\+v1/);

    patchVersion = 2;
    const refreshDiffBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Refresh diff')
    ) as HTMLButtonElement;
    await act(async () => {
      refreshDiffBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /\+v2/);

    detailShouldFail = true;
    await act(async () => {
      emitInvalidate({ kinds: ['consoles'], ids: ['con-1'] });
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.match(host.textContent!, /Console not found/);

    // 3. NewConsoleModal keeps user-selected branch across background state.repos refresh
    const baseState = makeWorkspaceValue().state;
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ state: baseState }) },
          React.createElement(NewConsoleModal, { defaultRepoId: 'r1', onClose: () => {} })
        )
      );
      await new Promise((r) => setTimeout(r, 25));
    });
    const branchSel = host.querySelector('select[aria-label="Branch"]') as HTMLSelectElement;
    assert.ok(branchSel);
    await act(async () => {
      setControlValue(dom, branchSel, 'release', 'change');
    });
    assert.equal(branchSel.value, 'release');

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...baseState, repos: [...baseState.repos] }
            })
          },
          React.createElement(NewConsoleModal, { defaultRepoId: 'r1', onClose: () => {} })
        )
      );
      await new Promise((r) => setTimeout(r, 25));
    });
    const branchSelAfter = host.querySelector('select[aria-label="Branch"]') as HTMLSelectElement;
    assert.equal(branchSelAfter.value, 'release');
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => {
      root.unmount();
    });
    tEnv.close();
  }
});

test('NewConsoleModal, ConfigureConsoleModal, and ConsolesPage support named preview subdomains, hints, badges, and search', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/consoles' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');

  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/inspect')) {
      return jsonResponse({ branches: ['main', 'release'] });
    }
    if (url === '/api/consoles' && method === 'POST') {
      return jsonResponse({ ok: true, console: { id: 'con-named', status: 'running', ...body } });
    }
    if (url === '/api/consoles/con-named' && method === 'PATCH') {
      return jsonResponse({ id: 'con-named', ...body });
    }
    if (url === '/api/consoles/con-named' && method === 'GET') {
      return jsonResponse({
        id: 'con-named',
        projectId: 'p1',
        repoId: 'r1',
        status: 'stopped',
        branch: 'main',
        previewSubdomain: 'shell-lab',
        networkMode: 'bridge',
        lifetimeMinutes: 60
      });
    }
    return jsonResponse({});
  }) as typeof fetch;

  const host = env.host;
  const root = createRoot(host);
  const previewOrigin = {
    mode: 'origin',
    baseOrigin: 'https://preview.example.com',
    suffix: 'preview.example.com',
    scheme: 'https'
  };

  try {
    clearApiCache();

    // 1. NewConsoleModal shows previewOrigin hint and submits previewSubdomain when provided
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...makeWorkspaceValue().state, previewOrigin }
            })
          },
          React.createElement(NewConsoleModal, { key: 'con-new', defaultRepoId: 'r1', onClose: () => {} })
        )
      );
    });
    const subdomainInput = host.querySelector('input[aria-label="Preview subdomain"]') as HTMLInputElement;
    assert.ok(subdomainInput);
    await act(async () => {
      setControlValue(dom, subdomainInput, 'Shell-Lab', 'both');
    });
    assert.match(host.textContent!, /Preview URL: https:\/\/shell-lab\.preview\.example\.com/);

    const startBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Start console')) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    const postCall = calls.find((c) => c.url === '/api/consoles' && c.method === 'POST')!;
    assert.equal(postCall.body.previewSubdomain, 'shell-lab');

    // 2. ConfigureConsoleModal updates and clears previewSubdomain
    const conItem = {
      id: 'con-named',
      repoId: 'r1',
      projectId: 'p1',
      status: 'running',
      branch: 'main',
      previewSubdomain: 'shell-lab',
      lifetimeMinutes: 60,
      created: '2026-12-09T10:00:00Z'
    };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ state: { ...makeWorkspaceValue().state, previewOrigin } }) },
          React.createElement(ConfigureConsoleModal, { key: 'con-cfg', consoleItem: conItem, onClose: () => {} })
        )
      );
    });
    assert.match(host.textContent!, /shell-lab\.preview\.example\.com/);
    const cfgSubInput = host.querySelector('input[aria-label="Preview subdomain"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, cfgSubInput, 'shell-v2', 'both');
    });
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Save changes')) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    assert.equal(calls.filter((c) => c.url === '/api/consoles/con-named' && c.method === 'PATCH').at(-1)!.body.previewSubdomain, 'shell-v2');

    await act(async () => {
      setControlValue(dom, cfgSubInput, '', 'both');
    });
    await act(async () => {
      saveBtn.click();
    });
    assert.equal(calls.filter((c) => c.url === '/api/consoles/con-named' && c.method === 'PATCH').at(-1)!.body.previewSubdomain, null);

    // 3. ConsolesPage shows badge and searches by previewSubdomain/host, and ConsoleDetail displays badge
    const cNamed = { id: 'con-named', projectId: 'p1', repoId: 'r1', status: 'running', branch: 'main', previewSubdomain: 'shell-lab', created: '2026-12-09T10:00:00Z' };
    const cOther = { id: 'con-other', projectId: 'p1', repoId: 'r1', status: 'running', branch: 'feat/plain', created: '2026-12-09T10:00:00Z' };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...makeWorkspaceValue().state, consoles: [cNamed, cOther], previewOrigin }
            })
          },
          React.createElement(ConsolesPage)
        )
      );
    });
    assert.match(host.textContent!, /shell-lab\.preview\.example\.com/);
    const searchInput = host.querySelector('input[placeholder="Filter consoles…"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, searchInput, 'shell-lab.preview', 'both');
    });
    assert.match(host.textContent!, /shell-lab\.preview\.example\.com/);
    assert.doesNotMatch(host.textContent!, /feat\/plain/);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...makeWorkspaceValue().state, previewOrigin }
            })
          },
          React.createElement(ConsolesPage, { consoleId: 'con-named' })
        )
      );
      await new Promise((r) => setTimeout(r, 25));
    });
    assert.match(host.textContent!, /shell-lab\.preview\.example\.com/);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => {
      root.unmount();
    });
    env.close();
  }
});

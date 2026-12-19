import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'admin-1', name: 'Admin', role: 'owner' },
    state: {
      projects: [{ id: 'p-1', name: 'Project 1' }],
      repos: [],
      jobs: [],
      changes: [],
      connections: [
        {
          id: 'conn-1',
          name: 'Primary Conn',
          provider: 'anthropic',
          status: 'connected',
          ownerId: 'admin-1',
          shared: true,
          models: [
            { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true },
            { id: 'claude-haiku-4', name: 'Claude Haiku 4', reasoning: false }
          ]
        },
        {
          id: 'conn-2',
          name: 'Backup Conn',
          provider: 'openai',
          status: 'connected',
          ownerId: 'admin-1',
          shared: true,
          models: [{ id: 'gpt-5', name: 'GPT-5', reasoning: true }]
        }
      ]
    },
    catalog: [],
    refresh: async () => {},
    project: 'all',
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
    theme: 'dark',
    setTheme: () => {},
    ...overrides
  };
}

function setSelectValue(win: Window, select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor((win as any).HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new (win as any).Event('change', { bubbles: true }));
}

async function flush(times = 5) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

test('FallbackModelSettingsPanel adds, reorders, flags duplicates, removes, saves, and clears', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/settings?tab=fallback-models' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { FallbackModelSettingsPanel } = await import('../src/web/pages/fallback-model-settings.js');

  const origFetch = globalThis.fetch;
  const puts: any[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.includes('/api/settings/fallback-models') && method === 'GET') {
      return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/api/settings/fallback-models') && method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      return new Response(JSON.stringify({ entries: body.entries, updatedAt: new Date().toISOString() }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const container = env.dom.window.document.createElement('div');
  env.dom.window.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(WorkspaceContext.Provider, { value: makeWorkspaceValue() }, React.createElement(FallbackModelSettingsPanel)));
    });
    await flush();

    // Add two identical rows -> duplicate warning + Save disabled
    const addBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add fallback model'))!;
    await act(async () => { addBtn().click(); });
    await act(async () => { addBtn().click(); });
    assert.match(container.textContent || '', /Duplicate connection and model entry/);

    const saveBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Save fallback chain')) as HTMLButtonElement;
    assert.equal(saveBtn().disabled, true);

    // Switch second row to conn-2 -> duplicate cleared
    const connSelect2 = container.querySelector('select[aria-label="Fallback connection 2"]') as HTMLSelectElement;
    await act(async () => { setSelectValue(env.dom.window as any, connSelect2, 'conn-2'); });
    assert.doesNotMatch(container.textContent || '', /Duplicate connection and model entry/);
    assert.equal(saveBtn().disabled, false);

    // Move second row up
    const moveUp2 = container.querySelector('button[aria-label="Move fallback 2 up"]') as HTMLButtonElement;
    await act(async () => { moveUp2.click(); });
    const firstConnAfterMove = container.querySelector('select[aria-label="Fallback connection 1"]') as HTMLSelectElement;
    assert.equal(firstConnAfterMove.value, 'conn-2');

    // Save
    await act(async () => { saveBtn().click(); });
    await flush();
    assert.equal(puts.length, 1);
    assert.deepEqual(puts[0].entries, [
      { connectionId: 'conn-2', model: 'gpt-5' },
      { connectionId: 'conn-1', model: 'claude-sonnet-4' }
    ]);

    // Remove row 1 and clear all
    const remove1 = container.querySelector('button[aria-label="Remove fallback 1"]') as HTMLButtonElement;
    await act(async () => { remove1.click(); });
    const clearBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear all')) as HTMLButtonElement;
    await act(async () => { clearBtn.click(); });
    await flush();
    assert.equal(puts.length, 2);
    assert.deepEqual(puts[1].entries, []);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    env.close();
  }
});

test('ConfigureRepoModal toggles Inherit / Disable / Custom override and submits null / [] / array', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { ConfigureRepoModal } = await import('../src/web/pages/modals-repo.js');

  const origFetch = globalThis.fetch;
  const patches: any[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.includes('/inspect')) {
      return new Response(JSON.stringify({ branches: ['main'] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/api/settings/fallback-models')) {
      return new Response(JSON.stringify({ entries: [{ connectionId: 'conn-2', model: 'gpt-5' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.includes('/api/repos/repo-1') && method === 'PATCH') {
      const body = JSON.parse(init.body);
      patches.push(body);
      return new Response(JSON.stringify({ id: 'repo-1', ...body }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const container = env.dom.window.document.createElement('div');
  env.dom.window.document.body.appendChild(container);
  const root = createRoot(container);

  const repo = {
    id: 'repo-1',
    name: 'Demo Repo',
    projectId: 'p-1',
    source: '/tmp/demo',
    base: 'main',
    connectionId: 'conn-1',
    model: 'claude-sonnet-4',
    thinkingLevel: 'medium',
    autonomy: 'prepare',
    fallbackModels: null
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(ConfigureRepoModal, { repo, onClose: () => {} })
        )
      );
    });
    await flush();

    // Global summary visible in Inherit mode
    assert.match(container.textContent || '', /Global default: 1 fallback model/);

    const saveBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Save settings')) as HTMLButtonElement;
    const modeBtn = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement;

    // Disable -> sends fallbackModels: []
    await act(async () => { modeBtn('Disable').click(); });
    await act(async () => { saveBtn().click(); });
    await flush();
    assert.deepEqual(patches[0].fallbackModels, []);

    // Custom override with 0 entries shows error and blocks submit
    await act(async () => { modeBtn('Custom override').click(); });
    await act(async () => { saveBtn().click(); });
    await flush();
    assert.equal(patches.length, 1);
    assert.match(container.textContent || '', /Add at least one fallback model/);

    // Add entry and save -> sends array
    const addBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add fallback model')) as HTMLButtonElement;
    await act(async () => { addBtn.click(); });
    await act(async () => { saveBtn().click(); });
    await flush();
    assert.deepEqual(patches[1].fallbackModels, [{ connectionId: 'conn-1', model: 'claude-sonnet-4' }]);

    // Back to Inherit global -> sends null
    await act(async () => { modeBtn('Inherit global').click(); });
    await act(async () => { saveBtn().click(); });
    await flush();
    assert.equal(patches[2].fallbackModels, null);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    env.close();
  }
});

test('SessionView renders collapsible fallback history banner only when fallbackAttempts is non-empty', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/sessions/job-fb' });
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { SessionView } = await import('../src/web/session-view.js');

  const origFetch = globalThis.fetch;
  let currentJob: any = {
    id: 'job-fb',
    repoId: 'repo-1',
    projectId: 'p-1',
    kind: 'implement',
    title: 'Fallback Session',
    status: 'completed',
    prompt: 'Fix bug',
    model: 'gpt-5',
    initialModel: 'claude-sonnet-4',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    events: [],
    checks: [],
    fallbackAttempts: [
      {
        at: '2026-01-01T12:00:00.000Z',
        from: { connectionId: 'conn-1', model: 'claude-sonnet-4' },
        to: { connectionId: 'conn-2', model: 'gpt-5' },
        code: 'rate_limit',
        reason: 'HTTP 429 Too Many Requests',
        phase: 'prompt'
      }
    ]
  };

  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/api/jobs/job-fb/files')) {
      return new Response(JSON.stringify({ files: [], counts: { visible: 0, hidden: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/api/jobs/job-fb')) {
      return new Response(JSON.stringify(currentJob), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const container = env.dom.window.document.createElement('div');
  env.dom.window.document.body.appendChild(container);
  const root = createRoot(container);

  const wsValue = makeWorkspaceValue({
    state: {
      ...makeWorkspaceValue().state,
      repos: [{ id: 'repo-1', name: 'Demo Repo', projectId: 'p-1', base: 'main', model: 'claude-sonnet-4' }],
      jobs: [currentJob]
    }
  });

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue },
          React.createElement(SessionView, { id: 'job-fb' })
        )
      );
    });
    await flush();

    const banner = container.querySelector('.fallback-history-banner');
    assert.ok(banner, 'Expected fallback history banner');
    assert.match(banner.textContent || '', /Fallback active:.*switched 1 time/);
    assert.match(banner.textContent || '', /claude-sonnet-4 → gpt-5/);
    assert.match(banner.textContent || '', /rate_limit/);
    assert.match(banner.textContent || '', /HTTP 429 Too Many Requests/);

    // Re-render without fallbackAttempts -> banner hidden
    currentJob = { ...currentJob, id: 'job-no-fb', fallbackAttempts: [] };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: { ...wsValue, state: { ...wsValue.state, jobs: [currentJob] } } },
          React.createElement(SessionView, { id: 'job-no-fb' })
        )
      );
    });
    await flush();
    assert.equal(container.querySelector('.fallback-history-banner'), null);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = origFetch;
    clearApiCache();
    env.close();
  }
});

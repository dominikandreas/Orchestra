import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

function setupDom(url = 'http://localhost/deployments') {
  const dom = new JSDOM('<div id="root"></div>', { url });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true
  });
  return dom;
}

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'user-1', name: 'Admin', role: 'owner' },
    state: {
      projects: [{ id: 'p1', name: 'Project One' }],
      repos: [],
      jobs: [],
      changes: [],
      connections: [],
      deployments: [],
      externalDeployments: []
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

test('route parsing supports /deployments, /previews, and /external-deployments', async () => {
  const { parseRoute, buildUrl } = await import('../src/web/routes.js');

  assert.deepEqual(parseRoute('/deployments', ''), {
    page: 'deployments',
    id: null,
    project: 'all',
    query: {}
  });
  assert.deepEqual(parseRoute('/previews', ''), {
    page: 'deployments',
    id: null,
    project: 'all',
    query: {}
  });
  assert.deepEqual(parseRoute('/external-deployments', ''), {
    page: 'deployments',
    id: null,
    project: 'all',
    query: { category: 'external' }
  });
  assert.equal(buildUrl('deployments', null, 'p1'), '/deployments?project=p1');
});

test('DeploymentsPage renders empty state New deployment CTA for editors and displays lastUsed activity', async () => {
  const dom = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { DeploymentsPage, NewDeploymentModal } = await import('../src/web/pages.js');

  const openedModals: any[] = [];
  const host = document.getElementById('root')!;
  const root = createRoot(host);

  try {
    const readyRepo = {
      id: 'r1',
      name: 'web-app',
      projectId: 'p1',
      status: 'ready',
      base: 'main',
      previewCommand: 'npm run dev'
    };

    // Empty state with editor + ready repo shows New deployment CTA
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (node: any) => openedModals.push(node),
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos: [readyRepo],
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });

    assert.match(host.textContent!, /No deployments/);
    const emptyBtn = host.querySelector('.empty button.btn.btn-primary.btn-sm') as HTMLButtonElement | null;
    assert.ok(emptyBtn);
    assert.match(emptyBtn.textContent!, /New deployment/);

    await act(async () => {
      emptyBtn.click();
    });
    assert.equal(openedModals.length, 1);
    assert.equal(openedModals[0].type, NewDeploymentModal);

    // Viewer does not see New deployment CTA in empty state
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              canEdit: false,
              isAdmin: false,
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos: [readyRepo],
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });
    assert.equal(host.querySelector('.empty button'), null);

    // Active deployment displays lastUsed for Last activity
    const createdOld = new Date(Date.now() - 2 * 3600_000).toISOString();
    const recentLastUsed = Date.now() - 2000;
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos: [readyRepo],
                jobs: [],
                changes: [],
                connections: [],
                deployments: [
                  {
                    id: 'd1',
                    repoId: 'r1',
                    projectId: 'p1',
                    status: 'running',
                    branch: 'main',
                    created: createdOld,
                    lastUsed: recentLastUsed,
                    port: 5173
                  }
                ],
                externalDeployments: []
              }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });

    assert.match(host.textContent!, /Last activity (now|\ds)/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('NewDeploymentModal shows missing-command warning, disables when unready, and submits deployment', async () => {
  const dom = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { NewDeploymentModal, ConfigureRepoModal } = await import('../src/web/pages.js');

  const origFetch = globalThis.fetch;
  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    fetchCalls.push({ url, method, body });

    if (url.endsWith('/inspect')) {
      return new Response(JSON.stringify({ branches: ['main', 'feature-ui'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url === '/api/deployments' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, deployment: { id: 'dep-new', status: 'starting' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  try {
    clearApiCache();

    // 1. No ready repositories available
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue() },
          React.createElement(NewDeploymentModal, { key: "empty", onClose: () => {} })
        )
      );
    });
    assert.match(host.textContent!, /No ready repositories available\. Connect a repository first\./);
    const repoSelectEmpty = host.querySelector('select') as HTMLSelectElement;
    assert.equal(repoSelectEmpty.disabled, true);
    const startBtnEmpty = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Start deployment'))!;
    assert.equal(startBtnEmpty.disabled, true);

    // 2. Ready repo missing previewCommand shows warning banner & Configure repository button for admin
    const repoNoCmd = {
      id: 'r-nocmd',
      name: 'api-service',
      projectId: 'p1',
      status: 'ready',
      base: 'main'
    };
    const openedModals: any[] = [];
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: true,
              modal: (node: any) => openedModals.push(node),
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos: [repoNoCmd],
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(NewDeploymentModal, { key: "nocmd", defaultRepoId: 'r-nocmd', onClose: () => {} })
        )
      );
    });

    const warnBanner = host.querySelector('.note.note-warn');
    assert.ok(warnBanner);
    assert.match(warnBanner.textContent!, /Set a deployment command in repository settings before starting a deployment\./);
    const startBtnNoCmd = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Start deployment'))!;
    assert.equal(startBtnNoCmd.disabled, true);
    const configBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Configure repository'))!;
    assert.ok(configBtn);
    await act(async () => {
      configBtn.click();
    });
    assert.equal(openedModals.length, 1);
    assert.equal(openedModals[0].type, ConfigureRepoModal);
    assert.equal(openedModals[0].props.repo.id, 'r-nocmd');

    // 3. Ready repo with previewCommand shows command hint and submits
    const repoReady = {
      id: 'r-ready',
      name: 'web-client',
      projectId: 'p1',
      status: 'ready',
      base: 'main',
      previewCommand: 'npm run dev',
      port: 3000
    };
    let refreshed = false;
    let closed = false;
    const notices: string[] = [];

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              refresh: async () => { refreshed = true; },
              notify: (msg: string) => { notices.push(msg); },
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos: [repoReady],
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(NewDeploymentModal, { key: "ready", defaultRepoId: 'r-ready', onClose: () => { closed = true; } })
        )
      );
    });

    assert.match(host.textContent!, /Runs npm run dev on container port :3000\./);
    const startBtnReady = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Start deployment'))!;
    assert.equal(startBtnReady.disabled, false);

    const customInput = host.querySelector('input[placeholder*="staging"]') as HTMLInputElement;
    assert.ok(customInput);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(customInput, 'Staging UI');
      customInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      customInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });

    await act(async () => {
      startBtnReady.click();
    });

    const postCall = fetchCalls.find(c => c.url === '/api/deployments' && c.method === 'POST');
    assert.ok(postCall);
    assert.deepEqual(postCall.body, {
      repoId: 'r-ready',
      branch: 'main',
      customName: 'Staging UI',
      lifetimeMinutes: 30
    });
    assert.equal(refreshed, true);
    assert.equal(closed, true);
    assert.deepEqual(notices, ['Deployment starting']);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('RepositoriesPage renders Deploy action on ready repositories and opens NewDeploymentModal', async () => {
  const dom = setupDom('http://localhost/repositories');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { RepositoriesPage, NewDeploymentModal } = await import('../src/web/pages.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const openedModals: any[] = [];

  const repos = [
    { id: 'r1', name: 'ready-app', projectId: 'p1', status: 'ready', base: 'main' },
    { id: 'r2', name: 'cloning-app', projectId: 'p1', status: 'cloning', base: 'main' }
  ];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              modal: (node: any) => openedModals.push(node),
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos,
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(RepositoriesPage, {
            onNewRepo: () => {},
            onConfigureRepo: () => {},
            onStartJob: () => {}
          })
        )
      );
    });

    const deployBtns = [...host.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Deploy');
    assert.equal(deployBtns.length, 1);

    await act(async () => {
      deployBtns[0].click();
    });

    assert.equal(openedModals.length, 1);
    assert.equal(openedModals[0].type, NewDeploymentModal);
    assert.equal(openedModals[0].props.defaultRepoId, 'r1');

    // Viewers do not see Deploy button
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              canEdit: false,
              isAdmin: false,
              state: {
                projects: [{ id: 'p1', name: 'Project One' }],
                repos,
                jobs: [],
                changes: [],
                connections: [],
                deployments: [],
                externalDeployments: []
              }
            })
          },
          React.createElement(RepositoriesPage, {
            onNewRepo: () => {},
            onConfigureRepo: () => {},
            onStartJob: () => {}
          })
        )
      );
    });

    const viewerDeployBtns = [...host.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Deploy');
    assert.equal(viewerDeployBtns.length, 0);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

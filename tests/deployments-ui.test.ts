import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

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
  const env = createJsdomEnv({ url: 'http://localhost/deployments' });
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
    env.close();
  }
});

test('NewDeploymentModal shows missing-command warning, disables when unready, and submits deployment', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/deployments' });
  const { dom } = env;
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
      publicAccess: false,
      lifetimeMinutes: 30
    });
    assert.equal(refreshed, true);
    assert.equal(closed, true);
    assert.deepEqual(notices, ['Deployment starting']);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

test('RepositoriesPage renders Deploy action on ready repositories and opens NewDeploymentModal', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/repositories' });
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
    env.close();
  }
});

test('NewDeploymentModal, ConfigureDeploymentModal, DeploymentsPage, and ProjectWorkspace support named preview subdomains and hints', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/deployments' });
  const { dom } = env;
  const { register } = await import('node:module');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { NewDeploymentModal, ConfigureDeploymentModal, DeploymentsPage } = await import('../src/web/pages.js');
  const { setControlValue } = await import('./helpers/jsdom-react.js');

  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/inspect')) {
      return new Response(JSON.stringify({ branches: ['main', 'staging-ui'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url === '/api/deployments' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, deployment: { id: 'dep-new', status: 'starting', ...body } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.startsWith('/api/deployments/') && method === 'PATCH') {
      return new Response(JSON.stringify({ id: 'dep-1', ...body }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.startsWith('/api/workspace/projects/')) {
      return new Response(JSON.stringify({ sessions: [], scopes: [], agents: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url.includes('/knowledge?includeContent=false')) {
      return new Response(JSON.stringify({ files: [] }), {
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
  const previewOrigin = {
    mode: 'origin',
    baseOrigin: 'https://preview.example.com',
    suffix: 'preview.example.com',
    scheme: 'https'
  };
  const readyRepo = {
    id: 'r1',
    name: 'web-client',
    projectId: 'p1',
    status: 'ready',
    base: 'main',
    previewCommand: 'npm run dev',
    port: 3000
  };

  try {
    clearApiCache();

    // 1. NewDeploymentModal: placeholder[*="staging"] stays unique, live previewOrigin hint updates, submits normalized previewSubdomain
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: {
                ...makeWorkspaceValue().state,
                repos: [readyRepo],
                previewOrigin
              }
            })
          },
          React.createElement(NewDeploymentModal, { key: 'named-new', defaultRepoId: 'r1', onClose: () => {} })
        )
      );
    });

    const toggle = host.querySelector('input[aria-label="Public access"]') as HTMLInputElement;
    assert.equal(toggle.checked, false);
    assert.match(host.textContent!, /without signing in/);
    await act(async () => { toggle.click(); });
    const stagingMatches = host.querySelectorAll('input[placeholder*="staging"]');
    assert.equal(stagingMatches.length, 1);
    const customInput = stagingMatches[0] as HTMLInputElement;
    const subdomainInput = host.querySelector('input[aria-label="Preview subdomain"]') as HTMLInputElement;
    assert.ok(subdomainInput);

    await act(async () => {
      setControlValue(dom, customInput, 'Staging UI', 'both');
    });
    assert.match(host.textContent!, /https:\/\/staging-ui\.preview\.example\.com/);

    await act(async () => {
      setControlValue(dom, subdomainInput, 'Prod-Web', 'both');
    });
    assert.match(host.textContent!, /Preview URL: https:\/\/prod-web\.preview\.example\.com/);

    const startBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Start deployment')) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    const postCall = calls.find(c => c.url === '/api/deployments' && c.method === 'POST')!;
    assert.deepEqual(postCall.body, {
      repoId: 'r1',
      branch: 'main',
      customName: 'Staging UI',
      previewSubdomain: 'prod-web',
      publicAccess: true,
      lifetimeMinutes: 30
    });

    // 2. ConfigureDeploymentModal: omits previewSubdomain when untouched, sends updated value, and sends null when cleared
    const namedDep = {
      id: 'dep-1',
      repoId: 'r1',
      projectId: 'p1',
      status: 'running',
      branch: 'main',
      customName: 'Prod',
      previewSubdomain: 'prod-web',
      publicAccess: true,
      lifetimeMinutes: 30,
      created: '2026-12-09T10:00:00Z'
    };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: { ...makeWorkspaceValue().state, repos: [readyRepo], previewOrigin }
            })
          },
          React.createElement(ConfigureDeploymentModal, { key: 'cfg-untouched', deployment: namedDep, onClose: () => {} })
        )
      );
    });
    assert.match(host.textContent!, /prod-web\.preview\.example\.com/);
    const saveUntouched = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Save changes')) as HTMLButtonElement;
    await act(async () => {
      saveUntouched.click();
    });
    const patchUntouched = calls.filter(c => c.url === '/api/deployments/dep-1' && c.method === 'PATCH').at(-1)!;
    assert.equal('previewSubdomain' in patchUntouched.body, false);

    const cfgToggle = host.querySelector('input[aria-label="Public access"]') as HTMLInputElement;
    assert.equal(cfgToggle.checked, true);
    await act(async () => { cfgToggle.click(); });
    const cfgInput = host.querySelector('input[aria-label="Preview subdomain"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, cfgInput, '', 'both');
    });
    await act(async () => {
      saveUntouched.click();
    });
    const patchCleared = calls.filter(c => c.url === '/api/deployments/dep-1' && c.method === 'PATCH').at(-1)!;
    assert.equal(patchCleared.body.publicAccess, false);
    assert.equal(patchCleared.body.previewSubdomain, null);

    // 3. DeploymentsPage shows named preview host badge and filters by previewSubdomain / host
    const depNamed = {
      id: 'd-named',
      repoId: 'r1',
      projectId: 'p1',
      status: 'running',
      branch: 'main',
      publicAccess: true,
      previewSubdomain: 'canary-edge',
      created: '2026-12-09T10:00:00Z'
    };
    const depPlain = {
      id: 'd-plain',
      repoId: 'r1',
      projectId: 'p1',
      status: 'running',
      branch: 'feature-x',
      created: '2026-12-09T10:00:00Z'
    };
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: {
                ...makeWorkspaceValue().state,
                repos: [readyRepo],
                deployments: [depNamed, depPlain],
                previewOrigin
              }
            })
          },
          React.createElement(DeploymentsPage)
        )
      );
    });
    assert.match(host.textContent!, /canary-edge\.preview\.example\.com/);

    const filterInput = host.querySelector('input[placeholder="Filter deployments…"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, filterInput, 'public', 'both');
    });
    assert.ok(host.textContent!.includes('Public'));
    assert.ok(host.textContent!.includes('https://canary-edge.preview.example.com'));
    assert.doesNotMatch(host.textContent!, /feature-x/);
    await act(async () => {
      setControlValue(dom, filterInput, 'canary-edge.preview', 'both');
    });
    assert.match(host.textContent!, /canary-edge\.preview\.example\.com/);
    assert.doesNotMatch(host.textContent!, /feature-x/);

    // 4. ProjectWorkspace Live Deployments sidebar shows d.customName || d.previewSubdomain || d.branch
    register(
      'data:text/javascript,' +
        encodeURIComponent(
          'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
        )
    );
    const { ProjectWorkspace } = await import('../src/web/project-workspace.js');
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              state: {
                ...makeWorkspaceValue().state,
                repos: [readyRepo],
                deployments: [depNamed, depPlain],
                consoles: [],
                previewOrigin
              }
            })
          },
          React.createElement(ProjectWorkspace, { projectIdOverride: 'p1' })
        )
      );
      await new Promise(r => setTimeout(r, 20));
    });
    const sidebarNames = [...host.querySelectorAll('.pw-context-name')].map(el => el.textContent);
    assert.ok(sidebarNames.includes('canary-edge'), `Expected canary-edge in sidebar names: ${JSON.stringify(sidebarNames)}`);
    assert.ok(sidebarNames.includes('feature-x'), `Expected feature-x in sidebar names: ${JSON.stringify(sidebarNames)}`);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    env.close();
  }
});

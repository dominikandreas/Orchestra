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

function setupDom(url = 'http://localhost/project') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    sessionStorage: dom.window.sessionStorage,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true
  });
  return dom;
}

function setInputValue(dom: JSDOM, el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el.tagName === 'TEXTAREA'
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function makeWorkspaceValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'u1', name: 'Owner', role: 'owner' },
    state: {
      projects: [
        { id: 'p1', name: 'Core Platform', description: 'Shared backend and UI' },
        { id: 'p2', name: 'Docs Site', description: 'Public documentation' }
      ],
      repos: [],
      jobs: [],
      changes: [],
      workflows: [],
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

test('ProjectWorkspace directory filters projects, displays counts, and triggers selection or New project', async () => {
  const dom = setupDom('http://localhost/project');
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const selectedProjects: string[] = [];
  let newProjClicked = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              project: 'all',
              setProject: (id: string) => selectedProjects.push(id),
              state: {
                projects: [
                  { id: 'p1', name: 'Core Platform', description: 'API and worker' },
                  { id: 'p2', name: 'Docs Site', description: 'Static site' }
                ],
                repos: [{ id: 'r1', projectId: 'p1', name: 'api', status: 'ready' }],
                jobs: [{ id: 'j1', projectId: 'p1', title: 'Job', status: 'completed' }],
                changes: [{ id: 'c1', projectId: 'p1', status: 'open' }],
                workflows: []
              }
            })
          },
          React.createElement(ProjectWorkspace, {
            onNewProject: () => {
              newProjClicked++;
            }
          })
        )
      );
    });

    assert.match(host.textContent!, /Core Platform/);
    assert.match(host.textContent!, /Docs Site/);
    assert.match(host.textContent!, /1 repositories/);

    const newProjBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('New project')
    )!;
    assert.ok(newProjBtn);
    await act(async () => {
      newProjBtn.click();
    });
    assert.equal(newProjClicked, 1);

    const search = host.querySelector('[aria-label="Find a project"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(dom, search, 'Core');
    });
    assert.match(host.textContent!, /Core Platform/);
    assert.doesNotMatch(host.textContent!, /Docs Site/);

    const card = host.querySelector('.pw-project-card') as HTMLButtonElement;
    await act(async () => {
      card.click();
    });
    assert.deepEqual(selectedProjects, ['p1']);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('ProjectWorkspace single project manages repo sources/sync, subprojects CRUD with tree suggestions, knowledge + history, and memory', async () => {
  const dom = setupDom('http://localhost/project?project=p1');
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');

  clearApiCache();
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: any }> = [];

  const scopes: any[] = [
    { id: 'sc-root', projectId: 'p1', repoId: 'r-remote', name: 'backend', directory: '.', auto: true },
    { id: 'sc-app', projectId: 'p1', repoId: 'r-remote', name: 'App UI', directory: 'packages/app', auto: false }
  ];
  let memoryFiles: any[] = [
    { path: 'INSTRUCTIONS.md', content: 'Project rules', revision: 'rev-inst', missing: false, readOnly: false },
    { path: 'MEMORY.md', content: 'Shared memory', revision: 'rev-mem', missing: false, readOnly: false },
    { path: 'LEGACY-KNOWLEDGE.md', content: 'Old archive', revision: 'rev-leg', missing: false, readOnly: true },
    { path: 'subprojects/sc-app/MEMORY.md', content: 'App scope notes', revision: 'rev-sub', missing: false, readOnly: false }
  ];
  let canonicalRev = 'c-rev-2';
  let canonicalContent = '# Core Knowledge';
  let knowledgeFiles: any[] = [{ path: 'knowledge.md' }];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });

    const json = (data: any, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

    if (url === '/api/workspace/projects/p1' && method === 'GET') {
      return json({
        project: { id: 'p1', name: 'Core Platform' },
        scopes,
        sessions: [{ id: 's1', scopeId: 'sc-app', title: 'UI Work', agentName: 'Ada', mode: 'host', status: 'idle' }],
        agents: [{ id: 'ada', name: 'Ada' }]
      });
    }
    if (url === '/api/workspace/projects/p1/scopes' && method === 'POST') {
      const created = { id: 'sc-new', projectId: 'p1', repoId: body.repoId, name: body.name, directory: body.directory, auto: false };
      scopes.push(created);
      memoryFiles.push({
        path: `subprojects/${created.id}/MEMORY.md`,
        content: '',
        revision: 'rev-new-sub',
        missing: true,
        readOnly: false
      });
      return json(created);
    }
    if (url.startsWith('/api/workspace/projects/p1/scopes/') && method === 'PATCH') {
      const id = url.split('/').pop()!;
      const idx = scopes.findIndex((s) => s.id === id);
      scopes[idx] = { ...scopes[idx], ...body };
      return json(scopes[idx]);
    }
    if (url.startsWith('/api/workspace/projects/p1/scopes/') && method === 'DELETE') {
      const id = url.split('/').pop()!;
      const idx = scopes.findIndex((s) => s.id === id);
      if (idx !== -1) scopes.splice(idx, 1);
      memoryFiles = memoryFiles.filter((m) => !m.path.includes(`subprojects/${id}/`));
      return json({ ok: true, id });
    }
    if (url === '/api/workspace/projects/p1/memory' && method === 'GET') {
      return json(memoryFiles);
    }
    if (url === '/api/workspace/projects/p1/memory' && method === 'PUT') {
      const idx = memoryFiles.findIndex((m) => m.path === body.path);
      const updated = { path: body.path, content: body.content, revision: 'rev-updated', missing: false, readOnly: false };
      memoryFiles[idx] = updated;
      return json(updated);
    }
    if (url === '/api/projects/p1/knowledge?includeContent=false') {
      return json({ projectId: 'p1', revision: canonicalRev, files: knowledgeFiles });
    }
    if (url.startsWith('/api/projects/p1/knowledge?path=')) {
      return json({ projectId: 'p1', revision: canonicalRev, path: 'knowledge.md', content: canonicalContent });
    }
    if (url === '/api/projects/p1/knowledge' && method === 'PUT') {
      canonicalRev = 'c-rev-3';
      canonicalContent = body.content;
      if (!knowledgeFiles.some((f) => f.path === body.path)) knowledgeFiles.push({ path: body.path });
      return json({ projectId: 'p1', revision: canonicalRev, files: knowledgeFiles });
    }
    if (url === '/api/projects/p1/knowledge/history') {
      return json({
        history: [
          { revision: 'c-rev-2', created: new Date().toISOString(), message: 'Update project knowledge' },
          { revision: 'c-rev-1', created: new Date().toISOString(), message: 'Create project knowledge' }
        ]
      });
    }
    if (url.startsWith('/api/projects/p1/knowledge/revision/')) {
      const rev = url.split('/').pop()!;
      return json({
        projectId: 'p1',
        revision: rev,
        metadata: {
          name: 'Core Platform',
          description: '',
          knowledge: 'Old snapshot text',
          files: { 'knowledge.md': `Snapshot at ${rev}` }
        }
      });
    }
    if (url === '/api/repos/r-remote/tree?recursive=true') {
      return json({ files: ['packages/app/src/index.ts', 'packages/api/server.ts'] });
    }
    if (url === '/api/repos/r-self/tree?recursive=true') {
      return json({
        entries: [
          { path: 'docs', type: 'tree' },
          { path: 'src/web/index.ts', type: 'blob' }
        ]
      });
    }
    if (url === '/api/repos/r-remote/sync' && method === 'POST') {
      return json({ diverged: [] });
    }
    if (url.includes('/inspect')) {
      return json({ branches: ['main'] });
    }
    if (url.includes('/tree?')) {
      return json({ entries: [{ name: 'README.md', path: 'README.md', type: 'blob', size: 12 }] });
    }
    return json({});
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const configured: any[] = [];
  const openedWorkspace: Array<{ projectId: string; scopeId?: string }> = [];
  let modalNode: any = null;
  let rerender!: () => Promise<void>;

  const repos = [
    {
      id: 'r-remote',
      projectId: 'p1',
      name: 'backend',
      source: 'https://github.com/org/backend.git',
      base: 'main',
      status: 'ready',
      lastSync: new Date().toISOString(),
      diverged: ['release-1'],
      autonomy: 'prepare'
    },
    {
      id: 'r-self',
      projectId: 'p1',
      name: 'orchestra-self',
      source: '/srv/self-source',
      self: true,
      base: 'main',
      status: 'ready',
      autonomy: 'prepare'
    }
  ];

  const renderTree = (overrides: Record<string, any> = {}) =>
    React.createElement(
      WorkspaceContext.Provider,
      {
        value: makeWorkspaceValue({
          project: 'p1',
          modal: (node: any) => {
            modalNode = node;
            void rerender();
          },
          close: () => {
            modalNode = null;
            void rerender();
          },
          state: {
            projects: [{ id: 'p1', name: 'Core Platform', description: 'Shared backend and UI' }],
            repos,
            jobs: [],
            changes: [{ id: 'cr1', repoId: 'r-remote', projectId: 'p1', status: 'open', title: 'CR 1' }],
            workflows: [],
            connections: [],
            deployments: [],
            externalDeployments: []
          },
          ...overrides
        })
      },
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ProjectWorkspace, {
          onConfigureRepo: (r: any) => configured.push(r),
          onOpenWorkspace: (projectId: string, scopeId?: string) => openedWorkspace.push({ projectId, scopeId })
        }),
        modalNode
      )
    );

  rerender = async () => {
    await act(async () => {
      root.render(renderTree());
    });
  };

  try {
    await rerender();

    // 1. Repositories & Sources panel shows source pills, copyable source, Self-repository, Diverged warning, Sync & Configure
    assert.match(host.textContent!, /Remote Git/);
    assert.match(host.textContent!, /https:\/\/github\.com\/org\/backend\.git/);
    assert.match(host.textContent!, /Self-repository/);
    assert.match(host.textContent!, /Self mirror/);
    assert.match(host.textContent!, /Diverged branch on last sync:\s*release-1/);

    const syncBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sync')!;
    await act(async () => {
      syncBtn.click();
    });
    assert.ok(calls.some((c) => c.url === '/api/repos/r-remote/sync' && c.method === 'POST'));

    const configBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Configure')!;
    await act(async () => {
      configBtn.click();
    });
    assert.equal(configured[0].id, 'r-remote');

    // 2. Subprojects Manager: Default vs Custom, directory suggestions for BOTH { files } and { entries }
    assert.match(host.textContent!, /Default/);
    assert.match(host.textContent!, /Custom/);
    assert.match(host.textContent!, /1 chat session/);

    // Protected delete on auto root scope
    const autoDeleteBtn = host.querySelector('[aria-label="Delete backend"]') as HTMLButtonElement;
    assert.equal(autoDeleteBtn.disabled, true);
    assert.match(autoDeleteBtn.title, /protected/i);

    // Add subproject with directory suggestions ({ files } and { entries })
    const addSubBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Add subproject')
    )!;
    await act(async () => {
      addSubBtn.click();
    });
    assert.match(host.textContent!, /packages\/api/);
    assert.match(host.textContent!, /packages\/app/);

    // Switch repo selector to r-self which returns { entries }
    const repoSel = host.querySelector('[aria-label="Subproject repository"]') as HTMLSelectElement;
    await act(async () => {
      repoSel.value = 'r-self';
      repoSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.match(host.textContent!, /docs/);
    assert.match(host.textContent!, /src\/web/);

    // Click suggestion chip 'docs' -> fills directory and auto-fills name
    const docsChip = [...host.querySelectorAll('.pw-suggestion-chip')].find((b) =>
      b.textContent?.trim() === 'docs'
    ) as HTMLButtonElement;
    await act(async () => {
      docsChip.click();
    });
    const createSubBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Create subproject')
    ) as HTMLButtonElement;
    await act(async () => {
      createSubBtn.click();
    });
    assert.ok(
      calls.some(
        (c) =>
          c.url === '/api/workspace/projects/p1/scopes' &&
          c.method === 'POST' &&
          c.body.directory === 'docs'
      )
    );

    // Inline Edit custom scope shows revision rotation notice and calls PATCH
    const editAppBtn = host.querySelector('[aria-label="Edit App UI"]') as HTMLButtonElement;
    await act(async () => {
      editAppBtn.click();
    });
    assert.match(host.textContent!, /rotates this subproject revision/i);
    const editDirInput = host.querySelector('[aria-label="Edit subproject directory"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(dom, editDirInput, 'packages/api');
    });
    const saveEditBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save changes')
    ) as HTMLButtonElement;
    await act(async () => {
      saveEditBtn.click();
    });
    assert.ok(
      calls.some(
        (c) =>
          c.url === '/api/workspace/projects/p1/scopes/sc-app' &&
          c.method === 'PATCH' &&
          c.body.directory === 'packages/api'
      )
    );

    // Open chat with scopeId
    const openChatBtns = [...host.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('Open chat')
    );
    await act(async () => {
      openChatBtns[1].click();
    });
    assert.deepEqual(openedWorkspace.at(-1), { projectId: 'p1', scopeId: 'sc-app' });

    // Delete custom scope via Confirm modal
    const deleteAppBtn = host.querySelector('[aria-label="Delete App UI"]') as HTMLButtonElement;
    await act(async () => {
      deleteAppBtn.click();
    });
    assert.match(document.body.textContent!, /Delete subproject "App UI"\?/);
    const confirmDeleteBtn = [...document.querySelectorAll('.modal button')].find((b) =>
      b.textContent?.trim() === 'Delete subproject'
    ) as HTMLButtonElement;
    await act(async () => {
      confirmDeleteBtn.click();
    });
    assert.ok(
      calls.some(
        (c) => c.url === '/api/workspace/projects/p1/scopes/sc-app' && c.method === 'DELETE'
      )
    );

    // 3. Unified Knowledge & Workspace Memory + History + 64 KiB cap
    assert.match(host.textContent!, /Canonical metadata · Git-versioned/);
    const canonicalTa = host.querySelector('[aria-label="Content of knowledge.md"]') as HTMLTextAreaElement;
    assert.equal(canonicalTa.value, '# Core Knowledge');

    // Open Version History and inspect historical snapshot
    const histBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('History')
    ) as HTMLButtonElement;
    await act(async () => {
      histBtn.click();
    });
    assert.match(host.textContent!, /Read-only inspection/);
    assert.match(host.textContent!, /Snapshot at c-rev-2/);
    const closeHistBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Close history')
    ) as HTMLButtonElement;
    await act(async () => {
      closeHistBtn.click();
    });

    // Select Workspace Memory file (INSTRUCTIONS.md) and LEGACY-KNOWLEDGE.md
    const legacyBtn = [...host.querySelectorAll('.pw-file-list button')].find((b) =>
      b.textContent?.includes('Legacy Knowledge Archive')
    ) as HTMLButtonElement;
    await act(async () => {
      legacyBtn.click();
    });
    assert.match(host.textContent!, /Read-only archive/);
    assert.equal(
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Save memory')),
      undefined
    );

    const instBtn = [...host.querySelectorAll('.pw-file-list button')].find((b) =>
      b.textContent?.includes('Project Instructions')
    ) as HTMLButtonElement;
    await act(async () => {
      instBtn.click();
    });
    assert.match(host.textContent!, /Workspace memory · Loaded every chat turn/);
    const memTa = host.querySelector('[aria-label="Content of INSTRUCTIONS.md"]') as HTMLTextAreaElement;
    assert.equal(memTa.value, 'Project rules');

    // Exceeding 64 KiB disables Save memory and shows warning
    await act(async () => {
      setInputValue(dom, memTa, 'x'.repeat(65537));
    });
    assert.match(host.textContent!, /Exceeds 64 KiB cap/);
    const saveMemBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save memory')
    ) as HTMLButtonElement;
    assert.equal(saveMemBtn.disabled, true);

    // Valid edit saves via PUT /workspace/projects/p1/memory
    await act(async () => {
      setInputValue(dom, memTa, 'Updated project instructions');
    });
    assert.equal(saveMemBtn.disabled, false);
    await act(async () => {
      saveMemBtn.click();
    });
    assert.ok(
      calls.some(
        (c) =>
          c.url === '/api/workspace/projects/p1/memory' &&
          c.method === 'PUT' &&
          c.body.path === 'INSTRUCTIONS.md' &&
          c.body.content === 'Updated project instructions'
      )
    );

    // 4. Browse code switches to Code explorer tab for that repository
    const browseBtns = [...host.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('Browse code')
    );
    await act(async () => {
      browseBtns[1].click();
    });
    assert.match(host.textContent!, /Repository explorer/);
    assert.equal((host.querySelector('.pw-repo-selector select') as HTMLSelectElement).value, 'r-self');

    // 5. Viewer gating hides edit/sync/configure controls
    await act(async () => {
      root.render(renderTree({ canEdit: false, isAdmin: false }));
    });
    assert.equal([...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sync'), undefined);
    assert.equal(
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Add subproject')),
      undefined
    );
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('RepositoriesPage and ConfigureRepoModal display repo source/sync/diverged and conditionally send modified source', async () => {
  const dom = setupDom('http://localhost/repositories');
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { RepositoriesPage, ConfigureRepoModal } = await import('../src/web/pages.js');

  clearApiCache();
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: any }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/inspect')) {
      return new Response(JSON.stringify({ branches: ['main', 'dev'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ diverged: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  const nonSelfRepo = {
    id: 'r1',
    projectId: 'p1',
    name: 'app-repo',
    source: '/srv/app-repo',
    base: 'main',
    status: 'ready',
    lastSync: new Date().toISOString(),
    diverged: ['main']
  };
  const selfRepo = {
    id: 'r2',
    projectId: 'p1',
    name: 'self-repo',
    source: '/srv/self-source',
    self: true,
    base: 'main',
    status: 'ready'
  };

  try {
    // 1. RepositoriesPage renders source, lastSync, diverged, and admin Sync button
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: true,
              state: {
                projects: [{ id: 'p1', name: 'Core' }],
                repos: [nonSelfRepo, selfRepo],
                changes: [],
                jobs: [],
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
    assert.match(host.textContent!, /Local path/);
    assert.match(host.textContent!, /\/srv\/app-repo/);
    assert.match(host.textContent!, /Last synced:/);
    assert.match(host.textContent!, /Diverged: main/);
    assert.match(host.textContent!, /Self mirror/);

    const syncBtns = [...host.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Sync');
    assert.equal(syncBtns.length, 2);
    await act(async () => {
      syncBtns[0].click();
    });
    assert.ok(calls.some((c) => c.url === '/api/repos/r1/sync' && c.method === 'POST'));

    // 2. ConfigureRepoModal omits source when unchanged, includes source when modified on non-self repo
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ isAdmin: true }) },
          React.createElement(ConfigureRepoModal, { key: 'm1', repo: nonSelfRepo, onClose: () => {} })
        )
      );
    });
    const saveBtn1 = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save settings')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn1.click();
    });
    const patchUnchanged = calls.find((c) => c.url === '/api/repos/r1' && c.method === 'PATCH');
    assert.ok(patchUnchanged);
    assert.equal('source' in patchUnchanged.body, false, 'Unmodified source must not be sent');

    const srcInput = host.querySelector('[aria-label="Repository source"]') as HTMLInputElement;
    assert.equal(srcInput.readOnly, false);
    await act(async () => {
      setInputValue(dom, srcInput, 'https://github.com/org/new-app.git');
    });
    await act(async () => {
      saveBtn1.click();
    });
    const patchModified = calls.filter((c) => c.url === '/api/repos/r1' && c.method === 'PATCH').at(-1)!;
    assert.equal(patchModified.body.source, 'https://github.com/org/new-app.git');

    // 3. ConfigureRepoModal keeps source read-only on self repository and never sends source
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWorkspaceValue({ isAdmin: true }) },
          React.createElement(ConfigureRepoModal, { key: 'm2', repo: selfRepo, onClose: () => {} })
        )
      );
    });
    const selfSrcInput = host.querySelector('[aria-label="Repository source"]') as HTMLInputElement;
    assert.equal(selfSrcInput.readOnly, true);
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('ChatWorkspace cross-links onOpenProject, pre-selects initialScopeId, and SearchCommandModal has Go to Project', async () => {
  const dom = setupDom('http://localhost/chat?project=p1&scopeId=sc-app');
  const { createRoot } = await import('react-dom/client');
  const { ChatWorkspace } = await import('../src/web/chat-workspace.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { SearchCommandModal } = await import('../src/web/pages.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  let openedProject = 0;
  const navigated: string[] = [];

  const api = async (path: string) => {
    if (path.endsWith('/connections')) return [];
    if (path === '/workspace/projects/p1') {
      return {
        sessions: [],
        scopes: [
          { id: 'sc-root', name: 'Root', directory: '.', auto: true },
          { id: 'sc-app', name: 'App UI', directory: 'packages/app', auto: false }
        ],
        agents: [],
        sandbox: { available: false }
      };
    }
    return {};
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'p1', name: 'Core Platform' }],
          repos: [],
          connections: [],
          projectId: 'p1',
          sessionId: null,
          initialScopeId: 'sc-app',
          canEdit: true,
          isAdmin: true,
          onProject: () => {},
          onSession: () => {},
          onOpenProject: () => {
            openedProject++;
          }
        })
      );
    });

    const scopePill = [...host.querySelectorAll('.ws-scope-pill')].find((b) =>
      b.textContent?.includes('App UI')
    ) as HTMLButtonElement;
    assert.equal(scopePill.getAttribute('aria-pressed'), 'true');

    const launchpadProjBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Project page & knowledge')
    ) as HTMLButtonElement;
    assert.ok(launchpadProjBtn);
    await act(async () => {
      launchpadProjBtn.click();
    });
    assert.equal(openedProject, 1);

    const sidebarProjBtn = host.querySelector('.ws-inline-project-link') as HTMLButtonElement;
    assert.ok(sidebarProjBtn);
    await act(async () => {
      sidebarProjBtn.click();
    });
    assert.equal(openedProject, 2);

    // SearchCommandModal exposes Go to Project
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              go: (p: string) => navigated.push(p)
            })
          },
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
    const combo = host.querySelector('[role="combobox"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(dom, combo, 'Project');
    });
    const goProjectOpt = [...host.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes('Go to Project')
    ) as HTMLButtonElement;
    assert.ok(goProjectOpt);
    await act(async () => {
      goProjectOpt.click();
    });
    assert.deepEqual(navigated, ['project']);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

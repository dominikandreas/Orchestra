import { test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import React, { act } from 'react';
import { createJsdomEnv, setControlValue } from './helpers/jsdom-react.js';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function load(url, context, nextLoad) { if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" }; return nextLoad(url, context); }'
    )
);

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
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { dom } = env;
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
      setControlValue(dom, search, 'Core');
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
    env.close();
  }
});

test('ProjectWorkspace single project manages repo sources/sync, subprojects CRUD with tree suggestions, knowledge + history, and memory', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project?project=p1' });
  const { dom } = env;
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

    // 0. Overview is Work-First: shows Recent conversations, Open Change Requests, and Knowledge & Memory summary CTA
    assert.match(host.textContent!, /Recent conversations/);
    assert.match(host.textContent!, /UI Work/);
    assert.match(host.textContent!, /Open Change Requests/);
    assert.match(host.textContent!, /Open Knowledge & Memory/);

    // Switch to Knowledge & Memory tab for Repositories config, Subprojects CRUD, Canonical Knowledge & Memory
    const knowledgeTab = [...host.querySelectorAll('[role="tab"]')].find((b) =>
      b.textContent?.includes('Knowledge & Memory')
    ) as HTMLButtonElement;
    assert.ok(knowledgeTab, 'Expected Knowledge & Memory tab');
    await act(async () => {
      knowledgeTab.click();
    });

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
      setControlValue(dom, editDirInput, 'packages/api');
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
      setControlValue(dom, memTa, 'x'.repeat(65537));
    });
    assert.match(host.textContent!, /Exceeds 64 KiB cap/);
    const saveMemBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Save memory')
    ) as HTMLButtonElement;
    assert.equal(saveMemBtn.disabled, true);

    // Valid edit saves via PUT /workspace/projects/p1/memory
    await act(async () => {
      setControlValue(dom, memTa, 'Updated project instructions');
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
    env.close();
  }
});

test('RepositoriesPage and ConfigureRepoModal display repo source/sync/diverged and conditionally send modified source', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/repositories' });
  const { dom } = env;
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
      setControlValue(dom, srcInput, 'https://github.com/org/new-app.git');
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
    env.close();
  }
});

test('ChatWorkspace cross-links onOpenProject, pre-selects initialScopeId, and SearchCommandModal has Go to Project', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/chat?project=p1&scopeId=sc-app' });
  const { dom } = env;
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
      setControlValue(dom, combo, 'Project');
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
    env.close();
  }
});

test('Markdown and WorkspaceMarkdown share hardened core while preserving respective class names', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { createRoot } = await import('react-dom/client');
  const { Markdown } = await import('../src/web/markdown.js');
  const { WorkspaceMarkdown } = await import('../src/web/workspace/WorkspaceMarkdown.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  const sample = [
    '![evil](https://evil.example/track.png)',
    '',
    'Math \\(x+1\\) and $\\rule{50em}{50em}$ and code `\\[keep\\]`.',
    '',
    '~~~txt',
    '\\(inside tilde\\)',
    '~~~',
    '',
    '```ts',
    'const x = "\\(inside backticks\\)";',
    '```',
    '',
    '[ok](https://example.com) [local](/docs) [js](javascript:alert(1)) [data](data:text/html,%3Csvg%3E) [proto](//evil.example) [bs](/\\evil.example)',
    '',
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |'
  ].join('\n');

  try {
    await act(async () => {
      root.render(React.createElement(Markdown, null, sample));
    });
    assert.ok(host.querySelector('.md'));
    assert.ok(host.querySelector('.code-block'));
    assert.ok(host.querySelector('.code-block-bar'));
    assert.ok(host.querySelector('.code-lang'));
    assert.ok(host.querySelector('.code-copy'));
    assert.equal(host.querySelectorAll('img').length, 0);
    assert.match(host.textContent!, /\[Image:\s*evil\]/);
    assert.ok(host.querySelector('.katex'));
    const katexRule = host.querySelector('.katex-rule') as HTMLElement;
    assert.ok(katexRule);
    assert.equal(katexRule.style.borderTopWidth, '20em', 'KaTeX maxSize: 20 must clamp 50em');
    assert.equal(katexRule.style.borderRightWidth, '20em');
    assert.ok(host.textContent!.includes('\\[keep\\]'));
    assert.ok(host.textContent!.includes('\\(inside tilde\\)'));
    assert.ok(host.textContent!.includes('\\(inside backticks\\)'));

    const extA = host.querySelector('a[href="https://example.com"]')!;
    assert.ok(extA);
    assert.equal(extA.getAttribute('target'), '_blank');
    assert.equal(extA.getAttribute('rel'), 'noopener noreferrer');

    const localA = host.querySelector('a[href="/docs"]')!;
    assert.ok(localA);
    assert.equal(localA.getAttribute('target'), null);

    assert.equal(host.querySelector('a[href^="javascript:"]'), null);
    assert.equal(host.querySelector('a[href^="data:"]'), null);
    assert.equal(host.querySelector('a[href="//evil.example"]'), null);
    assert.equal(host.querySelector('a[href="/\\evil.example"]'), null);
    assert.ok(host.querySelectorAll('.md-unsafe-link').length >= 4);

    await act(async () => {
      root.render(React.createElement(WorkspaceMarkdown, null, sample));
    });
    assert.ok(host.querySelector('.ws-md'));
    assert.ok(host.querySelector('.ws-code-block'));
    assert.ok(host.querySelector('.ws-code-header'));
    assert.ok(host.querySelector('.ws-code-lang'));
    assert.ok(host.querySelector('.ws-code-copy'));
    assert.ok(host.querySelector('.ws-table-wrap table'));
    assert.ok(host.querySelector('.ws-blocked-img'));
    assert.ok(host.querySelectorAll('.ws-unsafe-link').length >= 4);
    assert.equal(host.querySelectorAll('img').length, 0);
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('Attachments block active SVG/script URLs, use noopener noreferrer, and SubagentCard hooks order is stable', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { dom } = env;
  const origFileReader = globalThis.FileReader;
  const origOpen = dom.window.open;
  Object.assign(globalThis, { FileReader: dom.window.FileReader });

  const { createRoot } = await import('react-dom/client');
  const { processFiles, AttachmentInput, MessageAttachments } = await import('../src/web/attachments.js');
  const { SubagentCard } = await import('../src/web/subagent.js');

  const opened: Array<{ url: string; target?: string; features?: string }> = [];
  dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push({ url: String(url || ''), target, features });
    return null;
  }) as typeof window.open;

  const host = document.getElementById('root')!;
  const root = createRoot(host);

  try {
    // 1. processFiles routes image/svg+xml to text attachments instead of image data URLs
    const svgFile = new dom.window.File(['<svg onload="alert(1)"></svg>'], 'evil.svg', { type: 'image/svg+xml' });
    const pngFile = new dom.window.File([new Uint8Array([137, 80, 78, 71])], 'ok.png', { type: 'image/png' });
    const processed = await processFiles([svgFile, pngFile]);
    assert.equal(processed.images.length, 1);
    assert.equal(processed.images[0].name, 'ok.png');
    assert.equal(processed.attachments.length, 1);
    assert.equal(processed.attachments[0].name, 'evil.svg');

    // 2. AttachmentInput and MessageAttachments filter unsafe image URLs and pass noopener,noreferrer
    const mixedImages: any[] = [
      { type: 'image', name: 'bad-js.png', url: 'javascript:alert(1)' },
      { type: 'image', name: 'bad-svg.svg', url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
      { type: 'image', name: 'bad-svg-mime.svg', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' },
      { type: 'image', name: 'bad-html', url: 'data:text/html;base64,PHNjcmlwdD4=' },
      { type: 'image', name: 'safe-data.png', mimeType: 'image/png', data: 'iVBORw0KGgo=', url: 'data:image/png;base64,iVBORw0KGgo=' },
      { type: 'image', name: 'safe-https.png', url: 'https://example.com/pic.png' }
    ];

    await act(async () => {
      root.render(
        React.createElement(AttachmentInput, {
          images: mixedImages,
          attachments: [],
          onAdd: () => {},
          onRemoveImage: () => {},
          onRemoveAttachment: () => {}
        })
      );
    });
    assert.equal(host.querySelectorAll('img').length, 2);

    await act(async () => {
      root.render(React.createElement(MessageAttachments, { images: mixedImages, attachments: [] }));
    });
    const renderedImgs = [...host.querySelectorAll('img')] as HTMLImageElement[];
    assert.equal(renderedImgs.length, 2);
    assert.match(renderedImgs[0].src, /^data:image\/png;base64,/);
    assert.equal(renderedImgs[1].src, 'https://example.com/pic.png');

    await act(async () => {
      renderedImgs[1].click();
    });
    assert.deepEqual(opened, [
      { url: 'https://example.com/pic.png', target: '_blank', features: 'noopener,noreferrer' }
    ]);

    // 3. SubagentCard transitions between null and non-null subData without hooks errors
    await act(async () => {
      root.render(React.createElement(SubagentCard, { tool: { name: 'bash', args: {} } }));
    });
    assert.equal(host.innerHTML, '');

    await act(async () => {
      root.render(
        React.createElement(SubagentCard, {
          tool: { name: 'subagent', args: { task: 'Inspect module' } },
          isRunning: true
        })
      );
    });
    assert.match(host.textContent!, /SUBAGENT/);

    await act(async () => {
      root.render(React.createElement(SubagentCard, { tool: { name: 'bash', args: {} } }));
    });
    assert.equal(host.innerHTML, '');

    await act(async () => {
      root.render(
        React.createElement(SubagentCard, {
          tool: { name: 'subagent', args: { task: 'Check again' }, result: 'Done' },
          isRunning: false
        })
      );
    });
    assert.match(host.textContent!, /SUBAGENT/);
  } finally {
    globalThis.FileReader = origFileReader;
    dom.window.open = origOpen;
    await act(async () => root.unmount());
    env.close();
  }
});

test('ProjectWorkspace fixes nested main, empty settings route, raw Bearer blob previews, PDF sandbox, hljs core, and View conversation', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { dom } = env;
  dom.window.localStorage.setItem('relay.device', 'test-tok');
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');

  clearApiCache();
  const origFetch = globalThis.fetch;
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;
  const origOpen = dom.window.open;
  const origRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as any;

  const createdBlobs: Array<{ url: string; type: string }> = [];
  const revokedUrls: string[] = [];
  const opened: Array<{ url: string; target?: string; features?: string }> = [];
  let blobSeq = 0;

  URL.createObjectURL = ((b: Blob) => {
    const url = `blob:http://localhost/obj-${++blobSeq}`;
    createdBlobs.push({ url, type: b.type });
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revokedUrls.push(url);
  }) as typeof URL.revokeObjectURL;
  dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
    opened.push({ url: String(url || ''), target, features });
    return null;
  }) as typeof window.open;

  const fetchCalls: Array<{ url: string; method: string; auth?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const headers = init?.headers as Record<string, string> | undefined;
    const auth = headers?.Authorization || headers?.authorization;
    fetchCalls.push({ url, method, auth });

    const json = (data: any, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

    if (url === '/api/workspace/projects/p1') {
      return json({ project: { id: 'p1', name: 'Core' }, scopes: [], sessions: [], agents: [] });
    }
    if (url.startsWith('/api/projects/p1/knowledge')) {
      return json({ projectId: 'p1', revision: 'r1', files: [], path: 'knowledge.md', content: '' });
    }
    if (url === '/api/workspace/projects/p1/memory') {
      return json([]);
    }
    if (url.startsWith('/api/projects/p1/conversation')) {
      if (method === 'POST') return json({ ok: true });
      return json({ messages: [], running: false, jobs: [] });
    }
    if (url === '/api/repos/r1/inspect') {
      return json({ branches: ['main'] });
    }
    if (url.startsWith('/api/repos/r1/tree?')) {
      return json({
        entries: [
          { name: 'photo.png', path: 'photo.png', type: 'blob', size: 120 },
          { name: 'doc.pdf', path: 'doc.pdf', type: 'blob', size: 240 },
          { name: 'page.html', path: 'page.html', type: 'blob', size: 64 },
          { name: 'app.ts', path: 'app.ts', type: 'blob', size: 42 }
        ]
      });
    }
    if (url.startsWith('/api/repos/r1/blob?')) {
      if (url.includes('photo.png')) return json({ isBinary: true, size: 120, mediaType: 'image' });
      if (url.includes('doc.pdf')) return json({ isBinary: true, size: 240, mediaType: 'pdf' });
      if (url.includes('page.html')) return json({ content: '<script>alert(1)</script>', isBinary: false, size: 64 });
      if (url.includes('app.ts')) return json({ content: 'export const answer: number = 42;', isBinary: false, size: 42 });
    }
    if (url.startsWith('/api/repos/r1/raw?')) {
      if (url.includes('photo.png')) return new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 });
      if (url.includes('doc.pdf')) return new Response(new Blob(['pdf'], { type: 'application/pdf' }), { status: 200 });
      if (url.includes('page.html')) return new Response(new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), { status: 200 });
      return new Response(new Blob(['raw'], { type: 'text/plain' }), { status: 200 });
    }
    return json({});
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  const goCalls: Array<{ page: string; id: any; params: any }> = [];
  const modalNodes: any[] = [];

  try {
    // 1. Empty projects non-admin routes to settings without ?tab=projects; admin opens ProjectModal
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: false,
              project: 'all',
              state: { projects: [], repos: [], jobs: [], changes: [], workflows: [] },
              go: (page: string, id?: any, params?: any) => goCalls.push({ page, id, params })
            })
          },
          React.createElement(ProjectWorkspace)
        )
      );
    });
    assert.equal(host.querySelectorAll('main').length, 0);
    const openSettingsBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open settings')
    ) as HTMLButtonElement;
    await act(async () => {
      openSettingsBtn.click();
    });
    assert.deepEqual(goCalls, [{ page: 'settings', id: undefined, params: undefined }]);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              isAdmin: true,
              project: 'all',
              state: { projects: [], repos: [], jobs: [], changes: [], workflows: [] },
              modal: (node: any) => modalNodes.push(node)
            })
          },
          React.createElement(ProjectWorkspace)
        )
      );
    });
    const createProjBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Create project')
    ) as HTMLButtonElement;
    await act(async () => {
      createProjBtn.click();
    });
    assert.equal(modalNodes.length, 1);

    // 2. Unavailable project has no <main>
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              project: 'nonexistent',
              state: { projects: [{ id: 'p1', name: 'Core' }], repos: [], jobs: [], changes: [], workflows: [] }
            })
          },
          React.createElement(ProjectWorkspace)
        )
      );
    });
    assert.equal(host.querySelectorAll('main').length, 0);

    // 3. SingleProjectWorkspace: no <main>, Code Explorer raw bearer blobs, PDF sandbox, hljs core, and View conversation ->
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              project: 'p1',
              state: {
                projects: [{ id: 'p1', name: 'Core' }],
                repos: [{ id: 'r1', projectId: 'p1', name: 'backend', base: 'main', status: 'ready' }],
                jobs: [],
                changes: [],
                workflows: [],
                connections: [{ id: 'conn1', ownerId: 'u1', status: 'connected', provider: 'openai', models: ['gpt-5'] }]
              }
            })
          },
          React.createElement(ProjectWorkspace)
        )
      );
    });
    assert.equal(host.querySelectorAll('main').length, 0);

    const codeTab = [...host.querySelectorAll('[role="tab"]')].find((b) =>
      b.textContent?.trim().startsWith('Code')
    ) as HTMLButtonElement;
    await act(async () => {
      codeTab.click();
    });

    // Open photo.png -> fetched with Bearer header, no ?token=, rendered via blob URL
    const photoBtn = [...host.querySelectorAll('.pw-tree-row')].find((b) => b.textContent?.includes('photo.png')) as HTMLButtonElement;
    await act(async () => {
      photoBtn.click();
    });
    await flush();
    const previewImg = host.querySelector('.pw-image-preview') as HTMLImageElement;
    assert.ok(previewImg);
    assert.match(previewImg.src, /^blob:/);
    assert.ok(fetchCalls.some((c) => c.url.includes('/api/repos/r1/raw?') && c.auth === 'Bearer test-tok'));
    assert.equal(fetchCalls.some((c) => c.url.includes('token=')), false, 'Raw URL must never contain ?token=');
    const imgBlobUrl = previewImg.src;

    // Navigate back & open doc.pdf -> revokes image blob URL, renders sandboxed PDF iframe
    const backBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });
    assert.ok(revokedUrls.includes(imgBlobUrl), 'Image blob URL must be revoked on navigation');

    const pdfBtn = [...host.querySelectorAll('.pw-tree-row')].find((b) => b.textContent?.includes('doc.pdf')) as HTMLButtonElement;
    await act(async () => {
      pdfBtn.click();
    });
    await flush();
    const pdfIframe = host.querySelector('.pw-pdf-frame') as HTMLIFrameElement;
    assert.ok(pdfIframe);
    assert.match(pdfIframe.src, /^blob:/);
    assert.equal(pdfIframe.getAttribute('sandbox'), '');

    // Navigate back & open page.html -> clicking Raw wraps text/html as text/plain and opens with noopener,noreferrer
    const backBtn2 = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back') as HTMLButtonElement;
    await act(async () => {
      backBtn2.click();
    });
    const htmlBtn = [...host.querySelectorAll('.pw-tree-row')].find((b) => b.textContent?.includes('page.html')) as HTMLButtonElement;
    await act(async () => {
      htmlBtn.click();
    });
    await flush();
    const rawBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Raw') as HTMLButtonElement;
    await act(async () => {
      rawBtn.click();
    });
    await flush();
    assert.equal(opened.length, 1);
    assert.equal(opened[0].target, '_blank');
    assert.equal(opened[0].features, 'noopener,noreferrer');
    const rawOpenedEntry = createdBlobs.find((b) => b.url === opened[0].url)!;
    assert.equal(rawOpenedEntry.type, 'text/plain; charset=utf-8');
    const dlBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Download') as HTMLButtonElement;
    const beforeDlCount = createdBlobs.length;
    await act(async () => {
      dlBtn.click();
    });
    await flush();
    assert.equal(createdBlobs.length, beforeDlCount + 1);

    // Navigate back & open app.ts -> syntax highlighted via highlight.js/lib/core, Ask Coordinator -> View conversation ->
    const backBtn3 = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Back') as HTMLButtonElement;
    await act(async () => {
      backBtn3.click();
    });
    const tsBtn = [...host.querySelectorAll('.pw-tree-row')].find((b) => b.textContent?.includes('app.ts')) as HTMLButtonElement;
    await act(async () => {
      tsBtn.click();
    });
    await flush();
    assert.ok(host.querySelector('.pw-code-container .hljs-keyword'), 'TypeScript should highlight via hljs/lib/core');

    const lineNumCell = host.querySelector('.pw-code-num') as HTMLElement;
    await act(async () => {
      lineNumCell.click();
    });
    const linePrompt = host.querySelector('.pw-chat-panel-input') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(dom, linePrompt, 'Explain this constant');
    });
    const askBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Ask Coordinator')) as HTMLButtonElement;
    await act(async () => {
      askBtn.click();
    });
    await flush();
    const viewConvBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('View conversation')
    ) as HTMLButtonElement;
    assert.ok(viewConvBtn);
    await act(async () => {
      viewConvBtn.click();
    });
    assert.ok(host.querySelector('#pw-coordinator-section.pw-coordinator'), 'Clicking View conversation must switch to activity tab and mount coordinator');
  } finally {
    await act(async () => root.unmount());
    for (const b of createdBlobs) {
      assert.ok(revokedUrls.includes(b.url), `Blob URL ${b.url} must be revoked by unmount`);
    }
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    dom.window.open = origOpen;
    globalThis.ResizeObserver = origRO;
    env.close();
  }
});

test('ProjectWorkspace directory Chat button is not hijacked by parent card on keyboard Enter', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { ProjectWorkspace } = await import('../src/web/project-workspace.js');

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const selectedProjects: string[] = [];
  const openedWorkspaces: string[] = [];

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
                projects: [{ id: 'p1', name: 'Core Platform', description: 'API and worker' }],
                repos: [],
                jobs: [],
                changes: [],
                workflows: [],
                workspaceSessions: []
              }
            })
          },
          React.createElement(ProjectWorkspace, {
            onOpenWorkspace: (projectId: string) => openedWorkspaces.push(projectId)
          })
        )
      );
    });

    const card = host.querySelector('.pw-project-card') as HTMLElement;
    assert.ok(card);
    assert.equal(card.tagName.toLowerCase(), 'article');
    assert.equal(card.getAttribute('role'), null, 'Card container should not nest interactive role="button"');

    const chatBtn = [...card.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Chat')
    ) as HTMLButtonElement;
    assert.ok(chatBtn, 'Chat button should be rendered on project card');

    let keyEvent!: KeyboardEvent;
    await act(async () => {
      chatBtn.focus();
      keyEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true
      });
      chatBtn.dispatchEvent(keyEvent);
    });
    assert.equal(keyEvent.defaultPrevented, false, 'Parent card must not preventDefault Enter on Chat button');
    assert.deepEqual(selectedProjects, [], 'Enter on Chat button must not call setProject');

    await act(async () => {
      chatBtn.click();
    });
    assert.deepEqual(openedWorkspaces, ['p1']);
    assert.deepEqual(selectedProjects, [], 'Clicking Chat button must not bubble to setProject');
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('RepositoryExplorer Ask Coordinator sends saved worker defaults and confirms before clearing stale defaults', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/project' });
  const { dom } = env;
  const { createRoot } = await import('react-dom/client');
  const { clearApiCache } = await import('../src/web/lib.js');
  const { WorkspaceContext } = await import('../src/web/ui.js');
  const { RepositoryExplorer } = await import('../src/web/project-workspace-code.js');
  const { readWorkerDefault, saveWorkerDefault } = await import('../src/web/workspace/worker-defaults.js');
  const { unavailableWorkerDefault } = await import('../src/shared/worker-models.js');

  clearApiCache();
  const savedDefault = {
    mode: 'auto' as const,
    preset: 'capable' as const,
    pool: { kind: 'subset' as const, connectionIds: ['conn1'] }
  };
  saveWorkerDefault('u1', 'p1', savedDefault);

  const origFetch = globalThis.fetch;
  const origConfirm = window.confirm;
  const postBodies: any[] = [];
  let rejectStaleDefault = false;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    const json = (data: any, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (url === '/api/repos/r1/inspect') return json({ branches: ['main'] });
    if (url.startsWith('/api/repos/r1/tree?')) {
      return json({ entries: [{ name: 'app.ts', path: 'app.ts', type: 'blob', size: 42 }] });
    }
    if (url.startsWith('/api/repos/r1/blob?')) {
      return json({ content: 'export const answer: number = 42;', isBinary: false, size: 42 });
    }
    if (url === '/api/projects/p1/conversation' && method === 'POST') {
      const parsed = JSON.parse(String(init?.body || '{}'));
      postBodies.push(parsed);
      if (rejectStaleDefault && parsed.workerModels) {
        return json({ error: unavailableWorkerDefault }, 400);
      }
      return json({ ok: true });
    }
    return json({});
  }) as typeof fetch;

  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

  try {
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          {
            value: makeWorkspaceValue({
              me: { id: 'u1', name: 'Owner', role: 'owner' },
              project: 'p1',
              state: {
                projects: [{ id: 'p1', name: 'Core' }],
                repos: [{ id: 'r1', projectId: 'p1', name: 'backend', base: 'main', status: 'ready' }],
                jobs: [],
                changes: [],
                workflows: [],
                connections: [{ id: 'conn1', ownerId: 'u1', status: 'connected', provider: 'openai', models: ['gpt-5'] }]
              }
            })
          },
          React.createElement(RepositoryExplorer, {
            repos: [{ id: 'r1', projectId: 'p1', name: 'backend', base: 'main', status: 'ready' }]
          })
        )
      );
    });
    await flush();

    const tsBtn = [...host.querySelectorAll('.pw-tree-row')].find((b) => b.textContent?.includes('app.ts')) as HTMLButtonElement;
    await act(async () => { tsBtn.click(); });
    await flush();

    const lineNumCell = host.querySelector('.pw-code-num') as HTMLElement;
    await act(async () => { lineNumCell.click(); });
    const linePrompt = host.querySelector('.pw-chat-panel-input') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, linePrompt, 'Explain this constant'); });
    const askBtn = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Ask Coordinator')) as HTMLButtonElement;
    await act(async () => { askBtn().click(); });
    await flush();

    assert.equal(postBodies.length, 1);
    assert.deepEqual(postBodies[0].workerModels, savedDefault);

    // When the server rejects a stale saved default, confirming clears it and retries without workerModels.
    rejectStaleDefault = true;
    let confirmCalls = 0;
    window.confirm = () => { confirmCalls++; return true; };
    await act(async () => { lineNumCell.click(); });
    await act(async () => { lineNumCell.click(); });
    const prompt2 = host.querySelector('.pw-chat-panel-input') as HTMLTextAreaElement;
    await act(async () => { setControlValue(dom, prompt2, 'Retry after stale default'); });
    await act(async () => { askBtn().click(); });
    await flush();

    assert.equal(confirmCalls, 1);
    assert.equal(postBodies.length, 3);
    assert.deepEqual(postBodies[1].workerModels, savedDefault);
    assert.equal(postBodies[2].workerModels, undefined);
    assert.equal(readWorkerDefault('u1', 'p1'), undefined);
  } finally {
    await act(async () => root.unmount());
    window.confirm = origConfirm;
    globalThis.fetch = origFetch;
    clearApiCache();
    env.close();
  }
});

test('project headers stack on mobile and wrap actions without splitting status pills', () => {
  const css = fs.readFileSync('src/web/project-workspace.css', 'utf8');
  assert.match(css, /\.pw-heading\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /@media\s*\(max-width:\s*850px\)\s*\{\s*\.pw-heading\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;[^}]*gap:\s*14px/);
  assert.match(css, /\.pw-heading h1\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.pw-heading \.pw-editor-actions\s*\{[^}]*flex-wrap:\s*wrap;[^}]*flex-shrink:\s*1;[^}]*min-width:\s*0;[^}]*max-width:\s*100%/);
  assert.match(css, /\.pw-pill\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0/);
});

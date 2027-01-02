import { test } from 'bun:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';

function makeWsValue(overrides: Record<string, any> = {}) {
  return {
    me: { id: 'u-admin', username: 'admin', role: 'admin', admin: true },
    isAdmin: true,
    canEdit: true,
    project: '__global__',
    setProject: () => {},
    theme: 'dark',
    setTheme: () => {},
    catalog: [],
    state: {
      projects: [
        { id: 'proj-1', name: 'Core Platform' },
        { id: 'proj-2', name: 'Mobile App' }
      ],
      repos: [],
      jobs: [],
      changes: [],
      deployments: [],
      workflows: [],
      connections: [],
      agents: [],
      resources: [],
      mcpServers: [],
      workspaceSessions: [],
      consoles: []
    },
    refresh: async () => {},
    notify: () => {},
    run: async (fn: () => Promise<any>) => fn(),
    go: () => {},
    modal: () => {},
    close: () => {},
    ...overrides
  };
}

test('Guided GitHub MCP Wizard: modes, toolset presets/chips, read-only, live test with @octocat & pre-save tool toggle, POST', async () => {
  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string, init?: RequestInit) => {
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });
        if (url === '/api/mcp-servers/test' && method === 'POST') {
          return Response.json({
            ok: true,
            latencyMs: 42,
            testedAt: new Date().toISOString(),
            toolCount: 2,
            tools: [
              { name: 'list_issues', description: 'List repository issues' },
              { name: 'delete_branch', description: 'Delete a branch' }
            ],
            githubIdentity: {
              ok: true,
              login: 'octocat',
              name: 'The Octocat',
              htmlUrl: 'https://github.com/octocat',
              scopes: ['repo', 'read:org'],
              rateLimitRemaining: 4999
            }
          });
        }
        if (url === '/api/mcp-servers' && method === 'POST') {
          return Response.json({ id: 'mcp-gh-1', ...body });
        }
        return Response.json({});
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { McpServerModal } = await import('../src/web/pages/mcp-server-modal.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);
    let savedServer: any = null;
    let closed = false;

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWsValue() as any },
          React.createElement(McpServerModal, {
            initialPresetId: 'github',
            onSaved: (s) => { savedServer = s; },
            onClose: () => { closed = true; }
          })
        )
      );
    });

    // Switch transport to Docker then back to Remote
    const dockerBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Docker (stdio)')) as HTMLButtonElement;
    assert.ok(dockerBtn, 'Docker transport option should render');
    await act(async () => { dockerBtn.click(); });
    assert.ok(host.textContent?.includes('ghcr.io/github/github-mcp-server'));

    const remoteBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Remote (Copilot HTTP)')) as HTMLButtonElement;
    await act(async () => { remoteBtn.click(); });

    // Enter PAT
    const patInput = host.querySelector('input[type="password"]') as HTMLInputElement;
    assert.ok(patInput, 'PAT password input should render');
    await act(async () => { env.setControlValue(patInput, 'ghp_testtoken1234567890'); });

    // Click Triage (Read-Only) preset
    const triageBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Triage (Read-Only)')) as HTMLButtonElement;
    assert.ok(triageBtn);
    await act(async () => { triageBtn.click(); });

    // Toggle an extra toolset chip (Gists)
    const gistsChip = [...host.querySelectorAll('button.mcp-chip')].find((b) => b.textContent?.trim() === 'Gists') as HTMLButtonElement;
    assert.ok(gistsChip);
    await act(async () => { gistsChip.click(); });
    assert.equal(gistsChip.getAttribute('aria-pressed'), 'true');

    // Click Test connection
    const testBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Test connection')) as HTMLButtonElement;
    assert.ok(testBtn);
    await act(async () => { testBtn.click(); });

    const testCall = fetchCalls.find((c) => c.url === '/api/mcp-servers/test');
    assert.ok(testCall, 'Should POST /api/mcp-servers/test');
    assert.equal(testCall.body.verifyGitHub, true);
    assert.equal(testCall.body.env.Authorization, 'Bearer ghp_testtoken1234567890');
    assert.equal(testCall.body.env['X-MCP-Readonly'], 'true');
    assert.ok(testCall.body.env['X-MCP-Toolsets'].includes('gists'));

    // Verify rendered @octocat identity, latency, scopes, rate limit
    assert.ok(host.textContent?.includes('@octocat'));
    assert.ok(host.textContent?.includes('42ms'));
    assert.ok(host.textContent?.includes('repo, read:org'));
    assert.ok(host.textContent?.includes('4999'));

    // Disable 'delete_branch' pre-save
    const deleteToolCheckbox = [...host.querySelectorAll('.mcp-tool-item')]
      .find((el) => el.textContent?.includes('delete_branch'))
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.ok(deleteToolCheckbox);
    assert.equal(deleteToolCheckbox.checked, true);
    await act(async () => { deleteToolCheckbox.click(); });
    assert.equal(deleteToolCheckbox.checked, false);

    // Submit POST /api/mcp-servers
    const addBtn = [...host.querySelectorAll('.modal-footer button')].find((b) => b.textContent?.includes('Add MCP server')) as HTMLButtonElement;
    assert.ok(addBtn);
    await act(async () => { addBtn.click(); });

    const postCall = fetchCalls.find((c) => c.url === '/api/mcp-servers' && c.method === 'POST');
    assert.ok(postCall, 'Should POST /api/mcp-servers');
    assert.equal(postCall.body.presetId, 'github');
    assert.equal(postCall.body.type, 'sse');
    assert.equal(postCall.body.env.Authorization, 'Bearer ghp_testtoken1234567890');
    assert.equal(postCall.body.env['X-MCP-Readonly'], 'true');
    assert.deepEqual(postCall.body.disabledTools, ['delete_branch']);
    assert.ok(savedServer);
    assert.equal(closed, true);

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('Guided GitHub MCP Wizard secret-preserving PATCH uses envPatch without overwriting stored PAT', async () => {
  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string, init?: RequestInit) => {
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });
        return Response.json({ id: 'mcp-gh-1', ...body });
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { McpServerModal } = await import('../src/web/pages/mcp-server-modal.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    const existingServer = {
      id: 'mcp-gh-1',
      name: 'GitHub',
      description: 'Official GitHub MCP',
      type: 'sse',
      url: 'https://api.githubcopilot.com/mcp/',
      presetId: 'github',
      enabled: true,
      env: {
        Authorization: 'Bearer [REDACTED]',
        'X-MCP-Toolsets': 'context,repos,issues'
      }
    };

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWsValue() as any },
          React.createElement(McpServerModal, {
            server: existingServer,
            onClose: () => {}
          })
        )
      );
    });

    // Leave PAT blank, toggle Read-Only on, add Actions toolset
    const actionsChip = [...host.querySelectorAll('button.mcp-chip')].find((b) => b.textContent?.trim() === 'Actions') as HTMLButtonElement;
    assert.ok(actionsChip);
    await act(async () => { actionsChip.click(); });

    const readOnlyLabel = [...host.querySelectorAll('.mcp-inline-toggle')].find((el) => el.textContent?.includes('Read-Only Mode'));
    const readOnlySwitch = readOnlyLabel?.querySelector('button[role="switch"], input[type="checkbox"]') as HTMLElement;
    assert.ok(readOnlySwitch);
    await act(async () => { readOnlySwitch.click(); });

    const saveBtn = [...host.querySelectorAll('.modal-footer button')].find((b) => b.textContent?.includes('Save changes')) as HTMLButtonElement;
    assert.ok(saveBtn);
    assert.equal(saveBtn.disabled, false, 'Save should be enabled without re-entering PAT');
    await act(async () => { saveBtn.click(); });

    const patchCall = fetchCalls.find((c) => c.url === '/api/mcp-servers/mcp-gh-1' && c.method === 'PATCH');
    assert.ok(patchCall, 'Should PATCH /api/mcp-servers/mcp-gh-1');
    assert.equal(patchCall.body.env, undefined, 'Must not send full env object on secret-preserving PATCH');
    assert.ok(patchCall.body.envPatch, 'Must send envPatch');
    assert.equal('Authorization' in patchCall.body.envPatch, false, 'Must not overwrite Authorization when PAT is blank');
    assert.equal('GITHUB_PERSONAL_ACCESS_TOKEN' in patchCall.body.envPatch, false);
    assert.equal(patchCall.body.envPatch['X-MCP-Readonly'], 'true');
    assert.ok(patchCall.body.envPatch['X-MCP-Toolsets'].includes('actions'));

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('McpServerModal JSON multi-server import creates all parsed servers', async () => {
  const created: any[] = [];
  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string, init?: RequestInit) => {
        if (url === '/api/mcp-servers' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          created.push(body);
          return Response.json({ id: `mcp-${created.length}`, ...body });
        }
        return Response.json({});
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { McpServerModal } = await import('../src/web/pages/mcp-server-modal.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWsValue() as any },
          React.createElement(McpServerModal, {
            initialImportJson: true,
            onClose: () => {}
          })
        )
      );
    });

    const textarea = host.querySelector('.modal textarea') as HTMLTextAreaElement;
    assert.ok(textarea);
    const json = JSON.stringify({
      mcpServers: {
        playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' }
      }
    });
    await act(async () => { env.setControlValue(textarea, json); });

    assert.ok(host.textContent?.includes('Ready to import (2)'));
    const importBtn = [...host.querySelectorAll('.modal-footer button')].find((b) =>
      b.textContent?.includes('Import MCP servers (2)')
    ) as HTMLButtonElement;
    assert.ok(importBtn);
    await act(async () => { importBtn.click(); });

    assert.equal(created.length, 2);
    assert.equal(created[0].name, 'playwright');
    assert.equal(created[0].type, 'stdio');
    assert.equal(created[1].name, 'linear');
    assert.equal(created[1].type, 'sse');

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('AgentsPage MCP Hub renders hero card, filters, badges, and interactive per-tool disabledTools PATCH', async () => {
  const patchCalls: Array<{ url: string; body: any }> = [];
  const env = createJsdomEnv({
    url: 'http://localhost/?tab=mcp',
    globals: {
      fetch: async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          patchCalls.push({ url, body: JSON.parse(String(init.body)) });
        }
        return Response.json({});
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { AgentsPage } = await import('../src/web/pages/agents-page.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    // 1. No GitHub server -> Hero card rendered
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWsValue() as any },
          React.createElement(AgentsPage, { onStartWithAgent: () => {} })
        )
      );
    });
    assert.ok(host.textContent?.includes('Set up GitHub MCP'), 'Hero card CTA should render when no GitHub server exists');

    // 2. With GitHub + project server -> badges, filters, interactive tool checkboxes
    const wsWithServers = makeWsValue({
      state: {
        ...makeWsValue().state,
        mcpServers: [
          {
            id: 'mcp-gh',
            name: 'GitHub',
            type: 'sse',
            url: 'https://api.githubcopilot.com/mcp/',
            presetId: 'github',
            enabled: true,
            targets: ['chat', 'jobs'],
            minProfile: 'steward',
            env: { 'X-MCP-Readonly': 'true', 'X-MCP-Toolsets': 'repos,issues' },
            disabledTools: [],
            tools: [
              { name: 'list_issues', description: 'List issues' },
              { name: 'create_issue', description: 'Create issue' }
            ],
            lastTest: {
              ok: true,
              latencyMs: 55,
              githubIdentity: { ok: true, login: 'octocat' }
            }
          },
          {
            id: 'mcp-local',
            name: 'Postgres',
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-postgres'],
            enabled: true,
            projectId: 'proj-1',
            targets: ['jobs'],
            minProfile: 'orchestrator'
          }
        ]
      }
    });

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsWithServers as any },
          React.createElement(AgentsPage, { onStartWithAgent: () => {} })
        )
      );
    });

    assert.ok(!host.textContent?.includes('Set up GitHub MCP'), 'Hero card should hide once GitHub MCP is present');
    assert.ok(host.textContent?.includes('@octocat'));
    assert.ok(host.textContent?.includes('55ms'));
    assert.ok(host.textContent?.includes('Read-Only'));

    // Toggle a tool checkbox inside GitHub card
    const createIssueCb = [...host.querySelectorAll('.mcp-tool-item')]
      .find((el) => el.textContent?.includes('create_issue'))
      ?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    assert.ok(createIssueCb);
    await act(async () => { createIssueCb.click(); });

    const patch = patchCalls.find((c) => c.url === '/api/mcp-servers/mcp-gh');
    assert.ok(patch, 'Should PATCH /api/mcp-servers/mcp-gh');
    assert.deepEqual(patch.body.disabledTools, ['create_issue']);

    // Filter to Project only -> Postgres shown, GitHub hidden
    const projectFilterBtn = [...host.querySelectorAll('[role="radio"], button')].find(
      (b) => b.textContent?.trim() === 'Project'
    ) as HTMLButtonElement;
    assert.ok(projectFilterBtn);
    await act(async () => { projectFilterBtn.click(); });
    assert.ok(host.textContent?.includes('Postgres'));
    assert.ok(!host.textContent?.includes('https://api.githubcopilot.com/mcp/'));

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('GitHubRepoPicker in NewRepoModal & GuidedProjectModal: HTTPS/SSH, search, selection, and no fetch when unconfigured', async () => {
  const fetchUrls: string[] = [];
  const sampleRepos = [
    {
      id: 1,
      name: 'platform-api',
      fullName: 'acme/platform-api',
      owner: 'acme',
      private: true,
      htmlUrl: 'https://github.com/acme/platform-api',
      cloneUrl: 'https://github.com/acme/platform-api.git',
      sshUrl: 'git@github.com:acme/platform-api.git',
      defaultBranch: 'main',
      description: 'Core API service',
      language: 'TypeScript',
      updatedAt: '2026-01-01T00:00:00Z',
      archived: false
    },
    {
      id: 2,
      name: 'web-client',
      fullName: 'acme/web-client',
      owner: 'acme',
      private: false,
      htmlUrl: 'https://github.com/acme/web-client',
      cloneUrl: 'https://github.com/acme/web-client.git',
      sshUrl: 'git@github.com:acme/web-client.git',
      defaultBranch: 'develop',
      description: 'Frontend app',
      language: 'TypeScript',
      updatedAt: '2026-01-01T00:00:00Z',
      archived: false
    }
  ];

  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string) => {
        fetchUrls.push(url);
        if (url.startsWith('/api/integrations/github/status')) {
          return Response.json({
            configured: true,
            serverName: 'GitHub',
            identity: { ok: true, login: 'octocat' }
          });
        }
        if (url.startsWith('/api/integrations/github/repos')) {
          const u = new URL(url, 'http://localhost');
          const q = (u.searchParams.get('query') || '').toLowerCase();
          const repos = q ? sampleRepos.filter((r) => r.fullName.toLowerCase().includes(q)) : sampleRepos;
          return Response.json({ repos });
        }
        return Response.json({});
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { NewRepoModal } = await import('../src/web/pages/modals-repo.js');
    const { GuidedProjectModal } = await import('../src/web/pages/modals-project-setup.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    // 1. NewRepoModal without GitHub MCP: no fetch on mount, shows Connect GitHub MCP when on connect tab
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: makeWsValue() as any },
          React.createElement(NewRepoModal, {
            defaultProjectId: 'proj-1',
            onNewProject: () => {},
            onDone: async () => {},
            onClose: () => {}
          })
        )
      );
    });
    const connectTabBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Connect existing')) as HTMLButtonElement;
    await act(async () => { connectTabBtn.click(); });
    assert.equal(fetchUrls.length, 0, 'Must NOT fetch GitHub endpoints when no GitHub MCP is configured');
    assert.ok(host.textContent?.includes('Connect GitHub MCP'));

    // 2. NewRepoModal WITH GitHub MCP: Browse GitHub -> switch to SSH -> search -> select
    const wsWithGh = makeWsValue({
      state: {
        ...makeWsValue().state,
        mcpServers: [
          {
            id: 'mcp-gh',
            name: 'GitHub',
            type: 'sse',
            url: 'https://api.githubcopilot.com/mcp/',
            presetId: 'github',
            enabled: true
          }
        ]
      }
    });

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsWithGh as any },
          React.createElement(NewRepoModal, {
            defaultProjectId: 'proj-1',
            onNewProject: () => {},
            onDone: async () => {},
            onClose: () => {}
          })
        )
      );
    });
    const browseBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Browse GitHub')) as HTMLButtonElement;
    assert.ok(browseBtn);
    await act(async () => { browseBtn.click(); });

    assert.ok(fetchUrls.some((u) => u.startsWith('/api/integrations/github/repos')));
    assert.ok(host.textContent?.includes('acme/platform-api'));

    // Debounced search query triggers /api/integrations/github/repos?projectId=proj-1&query=web
    const searchInput = host.querySelector("input[aria-label=\"Search GitHub repositories\"]") as HTMLInputElement;
    assert.ok(searchInput);
    await act(async () => { env.setControlValue(searchInput, "web"); });
    await act(async () => { await new Promise((r) => setTimeout(r, 260)); });
    assert.ok(fetchUrls.some((u) => u.includes("/api/integrations/github/repos") && u.includes("query=web")));

    // Switch protocol to SSH via Segmented
    const sshBtn = [...host.querySelectorAll('.gh-picker-panel button')].find((b) => b.textContent?.trim() === 'SSH') as HTMLButtonElement;
    assert.ok(sshBtn);
    await act(async () => { sshBtn.click(); });

    // Select acme/web-client
    const webRow = [...host.querySelectorAll('.gh-picker-row')].find((b) => b.textContent?.includes('acme/web-client')) as HTMLButtonElement;
    assert.ok(webRow);
    await act(async () => { webRow.click(); });

    const inputs = [...host.querySelectorAll('.modal input')] as HTMLInputElement[];
    assert.ok(inputs.some((i) => i.value === 'web-client'), 'Repo name should populate');
    assert.ok(inputs.some((i) => i.value === 'git@github.com:acme/web-client.git'), 'SSH URL should populate');
    assert.ok(inputs.some((i) => i.value === 'develop'), 'Default branch should populate');

    // Verify Project <select> is still the FIRST <select> in .modal
    const firstSelect = host.querySelector('.modal select') as HTMLSelectElement;
    assert.equal(firstSelect.value, 'proj-1');

    // 3. GuidedProjectModal WITH GitHub MCP: Browse GitHub -> HTTPS select populates row
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsWithGh as any },
          React.createElement(GuidedProjectModal, { onClose: () => {}, onManual: () => {} })
        )
      );
    });
    const guidedBrowse = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Browse GitHub')) as HTMLButtonElement;
    assert.ok(guidedBrowse);
    await act(async () => { guidedBrowse.click(); });

    const apiRow = [...host.querySelectorAll('.gh-picker-row')].find((b) => b.textContent?.includes('acme/platform-api')) as HTMLButtonElement;
    assert.ok(apiRow);
    await act(async () => { apiRow.click(); });

    const field = (label: string) => {
      const el = [...host.querySelectorAll('label')].find((l) => l.textContent === label);
      assert.ok(el, `Label "${label}" must remain exact`);
      return el.querySelector('input') as HTMLInputElement;
    };
    assert.equal(field('Local path or Git URL').value, 'https://github.com/acme/platform-api.git');
    assert.equal(field('Repository name').value, 'platform-api');
    assert.equal(field('Default branch').value, 'main');

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('AgentModal External MCP Server Access supports inherit (null reset on PATCH) vs custom selection', async () => {
  const fetchCalls: Array<{ url: string; method: string; body?: any }> = [];
  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string, init?: RequestInit) => {
        const method = init?.method || 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        fetchCalls.push({ url, method, body });
        return Response.json({ id: 'agent-1', ...body });
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { AgentModal } = await import('../src/web/pages/modals-session.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    const wsValue = makeWsValue({
      state: {
        ...makeWsValue().state,
        mcpServers: [
          { id: 'mcp-1', name: 'GitHub', type: 'sse', enabled: true },
          { id: 'mcp-2', name: 'Project DB', type: 'stdio', enabled: true, projectId: 'proj-1' },
          { id: 'mcp-3', name: 'Other Project DB', type: 'stdio', enabled: true, projectId: 'proj-2' }
        ]
      }
    });

    // 1. Existing agent with custom mcpServers=['mcp-1'] defaults to custom; switching to inherit sends mcpServers: null
    const existingAgent = {
      id: 'agent-1',
      name: 'Reviewer',
      instructions: 'Review PRs carefully',
      projectId: 'proj-1',
      mcpServers: ['mcp-1']
    };

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue as any },
          React.createElement(AgentModal, { agent: existingAgent, onClose: () => {} })
        )
      );
    });

    // Should default to custom and show proj-1 scoped servers (mcp-1, mcp-2) but NOT mcp-3
    assert.ok(host.textContent?.includes('GitHub'));
    assert.ok(host.textContent?.includes('Project DB'));
    assert.ok(!host.textContent?.includes('Other Project DB'));

    // Switch to 'All enabled in scope' (inherit)
    const inheritBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('All enabled in scope')
    ) as HTMLButtonElement;
    assert.ok(inheritBtn);
    await act(async () => { inheritBtn.click(); });

    const saveBtn = [...host.querySelectorAll('.modal-footer button')].find((b) =>
      b.textContent?.includes('Save changes')
    ) as HTMLButtonElement;
    await act(async () => { saveBtn.click(); });

    const patchCall = fetchCalls.find((c) => c.url === '/api/agents/agent-1' && c.method === 'PATCH');
    assert.ok(patchCall);
    assert.equal(patchCall.body.mcpServers, null, 'Switching existing agent to inherit must send mcpServers: null');

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('McpTokensPanel bridge & SearchCommandModal MCP commands', async () => {
  const navCalls: any[] = [];
  const modalOpened: any[] = [];
  const env = createJsdomEnv({
    globals: {
      fetch: async (url: string) => {
        if (url === '/api/mcp/tokens') return Response.json([]);
        return Response.json({});
      }
    }
  });

  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { McpTokensPanel } = await import('../src/web/pages/mcp-tokens-panel.js');
    const { SearchCommandModal } = await import('../src/web/pages/modals-search.js');
    const { createRoot } = await import("react-dom/client");
    const host = env.host;
    const root = createRoot(host);

    const wsValue = makeWsValue({
      go: (...args: any[]) => navCalls.push(args),
      modal: (node: any) => modalOpened.push(node)
    });

    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue as any },
          React.createElement(McpTokensPanel)
        )
      );
    });

    assert.ok(host.textContent?.includes('External MCP Servers & GitHub Integration'));
    const manageBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Manage MCP servers')) as HTMLButtonElement;
    assert.ok(manageBtn);
    await act(async () => { manageBtn.click(); });
    assert.deepEqual(navCalls[0], ['agents', null, { tab: 'mcp' }]);

    // SearchCommandModal: searching "MCP" surfaces Go to MCP Servers, Connect GitHub MCP, Add MCP server
    await act(async () => {
      root.render(
        React.createElement(
          WorkspaceContext.Provider,
          { value: wsValue as any },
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

    const input = host.querySelector('input[role="combobox"]') as HTMLInputElement;
    await act(async () => { env.setControlValue(input, 'MCP'); });
    assert.ok(host.textContent?.includes('Go to MCP Servers'));
    assert.ok(host.textContent?.includes('Connect GitHub MCP'));
    assert.ok(host.textContent?.includes('Add MCP server'));

    await act(async () => root.unmount());
  } finally {
    env.close();
  }
});

test('Loading GitHub JSON applies preset governance and replaces prior credentials and safety settings', async () => {
  const created: any[] = [];
  const env = createJsdomEnv({ globals: {
    fetch: async (url: string, init?: RequestInit) => {
      assert.equal(url, '/api/mcp-servers');
      created.push(JSON.parse(String(init?.body)));
      return Response.json({ id: 'mcp-import' });
    }
  } });
  const { host } = env;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { McpServerModal } = await import('../src/web/pages/mcp-server-modal.js');
    await act(async () => root.render(React.createElement(WorkspaceContext.Provider,
      { value: makeWsValue({ project: 'proj-1' }) as any },
      React.createElement(McpServerModal, { initialImportJson: true, onClose: () => {} }))));
    const click = async (label: string) => {
      const button = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
      assert.ok(button, label);
      await act(async () => button.click());
    };
    const load = async (entry: object) => {
      await act(async () => env.setControlValue(host.querySelector('textarea')!, JSON.stringify({ imported: entry })));
      await click('Load into form');
    };
    const url = 'https://api.githubcopilot.com/mcp/';
    await load({ url, headers: { Authorization: 'Bearer first', 'X-MCP-Lockdown': 'true', 'X-MCP-Toolsets': 'repos', GITHUB_HOST: 'github.example.com' } });
    await click('Add MCP server');
    assert.equal(created[0].name, 'imported');
    assert.equal(created[0].minProfile, 'steward');
    assert.equal(created[0].overridesGlobal, true);
    assert.deepEqual(created[0].env, { Authorization: 'Bearer first', 'X-MCP-Lockdown': 'true', 'X-MCP-Toolsets': 'repos', GITHUB_HOST: 'github.example.com' });

    await click('Show');
    await click('{ } Import JSON');
    await load({ url });
    const pat = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    assert.equal(pat.value, '');
    assert.ok(host.querySelector<HTMLButtonElement>('.modal-footer .btn-primary')!.disabled);
    await act(async () => env.setControlValue(pat, 'second'));
    await click('Add MCP server');
    assert.deepEqual(created[1].env, { Authorization: 'Bearer second' });
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('AgentsPage responds to same-page MCP and Identities navigation even after local tab changes', async () => {
  const env = createJsdomEnv({ globals: { fetch: async () => Response.json({}) } });
  const { host } = env;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { AgentsPage } = await import('../src/web/pages/agents-page.js');
    const navigate = async (query: { tab?: string }) => {
      await act(async () => root.render(React.createElement(WorkspaceContext.Provider,
        { value: makeWsValue() as any }, React.createElement(AgentsPage, {
          initialTab: query.tab, navKey: query, onStartWithAgent: () => {}
        }))));
    };
    const activeTab = () => host.querySelector('.tabs .on')?.textContent;
    await navigate({});
    assert.equal(activeTab(), 'Agent Identities');
    await navigate({ tab: 'mcp' });
    assert.equal(activeTab(), 'MCP Servers');
    await act(async () => host.querySelectorAll<HTMLButtonElement>('.tabs button')[1].click());
    assert.equal(activeTab(), 'Skills & Prompts');
    await navigate({ tab: 'mcp' });
    assert.equal(activeTab(), 'MCP Servers');
    await navigate({});
    assert.equal(activeTab(), 'Agent Identities');
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('Inline GitHub onboarding uses the draft scope and Escape preserves the project or repo draft', async () => {
  const env = createJsdomEnv({ globals: { fetch: async () => Response.json({}) } });
  const { host } = env;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  try {
    const { WorkspaceContext } = await import('../src/web/ui.js');
    const { GuidedProjectModal } = await import('../src/web/pages/modals-project-setup.js');
    const { NewRepoModal, ConfigureRepoModal } = await import('../src/web/pages/modals-repo.js');
    const ws = makeWsValue({ project: 'proj-1' });
    let closes = 0;
    const onClose = () => { closes++; };
    const click = async (label: string) => {
      const button = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label));
      assert.ok(button, label);
      await act(async () => button.click());
    };
    const escape = async () => act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const check = async (modal: React.ReactElement, scope: string) => {
      await act(async () => root.render(React.createElement(WorkspaceContext.Provider, { value: ws as any }, modal)));
      if (modal.type === NewRepoModal) await click('Connect existing');
      const source = () => host.querySelector<HTMLInputElement>('input[placeholder^="/path/to/repo"]')!;
      await act(async () => env.setControlValue(source(), '/draft/source'));
      await click('Connect GitHub MCP');
      const dialogs = host.querySelectorAll('[role="dialog"]');
      assert.equal(dialogs.length, 2);
      assert.equal(dialogs[1].querySelector('select')?.value, scope);
      const before = closes;
      await escape();
      assert.equal(closes, before, 'Only the GitHub overlay should close');
      assert.equal(host.querySelectorAll('[role="dialog"]').length, 1);
      assert.equal(source().value, '/draft/source');
      await escape();
      assert.equal(closes, before + 1, 'Escape should work on the parent again');
    };
    await check(React.createElement(GuidedProjectModal, { onClose, onManual: () => {} }), '');
    await check(React.createElement(NewRepoModal, {
      defaultProjectId: 'proj-2', onClose, onDone: async () => {}, onNewProject: () => {}
    }), 'proj-2');
    await check(React.createElement(ConfigureRepoModal, {
      repo: { id: 'repo-1', projectId: 'proj-2', name: 'Existing repo' }, onClose
    }), 'proj-2');
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

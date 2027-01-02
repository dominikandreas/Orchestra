import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-mcp-first-class-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const {
  MCP_RUNTIME_TARGETS,
  GITHUB_TOOLSETS,
  GITHUB_TOOLSET_PRESETS,
  MCP_PRESET_CATALOG,
  buildGitHubMcpConfig,
  inspectGitHubMcpServer,
  parseMcpConfigJson
} = await import('../src/shared/mcp-catalog.js');
const {
  selectMcpServers,
  selectRuntimeMcpServers,
  connectMcpServers
} = await import('../src/server/mcp.js');
const {
  resolveGitExtraEnvForRemote
} = await import('../src/server/github-integration.js');
const { createAgyToolBridge } = await import('../src/server/agy-bridge.js');
const { renderWorkspacePrompt, renderWorkspaceAgyGuidance } = await import('../src/server/assistant-rules.js');
const { createSession, workspaceTools } = await import('../src/server/workspace-runtime.js');

const app = await createApp();
await app.ready();

const serversToClose: Server[] = [];
afterAll(async () => {
  for (const srv of serversToClose) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  await app.close();
  s.db.close();
  await rm(root, { recursive: true, force: true });
});

function actor(role: string, projectId: string) {
  const user = s.put('users', { name: role, role, projects: [projectId] });
  const token = s.token();
  s.put('devices', { userId: user.id, hash: s.hash(token) });
  return { user, token, headers: { authorization: `Bearer ${token}` } };
}

async function createMockStdioMcpScript(filename: string, tools: string[], secretToEcho = ''): Promise<string> {
  const scriptPath = join(root, filename);
  await writeFile(
    scriptPath,
    `import { createInterface } from 'node:readline';
const TOOLS = ${JSON.stringify(tools)};
const SECRET = ${JSON.stringify(secretToEcho)};
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (!m.id) return;
  let result = {};
  if (m.method === 'initialize') {
    result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } };
  } else if (m.method === 'tools/list') {
    result = { tools: TOOLS.map((name) => ({ name, description: 'Tool ' + name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } })) };
  } else if (m.method === 'tools/call') {
    const text = 'called:' + m.params.name + ':' + JSON.stringify(m.params.arguments || {}) + (SECRET ? ':secret=' + SECRET : '');
    result = { content: [{ type: 'text', text }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`
  );
  return scriptPath;
}

async function startLocalGitHubMock(expectedToken: string): Promise<{ baseUrl: string; port: number }> {
  const srv = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    if (req.url === '/user') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'x-oauth-scopes': 'repo, read:org',
        'x-ratelimit-remaining': '4999'
      });
      res.end(JSON.stringify({ login: 'octocat', name: 'The Octocat', html_url: 'https://github.com/octocat' }));
      return;
    }
    if (req.url?.startsWith('/user/repos')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 101,
            name: 'orchestra-app',
            full_name: 'octocat/orchestra-app',
            owner: { login: 'octocat' },
            private: true,
            html_url: 'https://github.com/octocat/orchestra-app',
            clone_url: 'https://github.com/octocat/orchestra-app.git',
            ssh_url: 'git@github.com:octocat/orchestra-app.git',
            default_branch: 'main',
            description: 'Main Orchestra repository',
            language: 'TypeScript',
            updated_at: '2027-01-01T00:00:00Z',
            archived: false
          },
          {
            id: 102,
            name: 'docs-site',
            full_name: 'octocat/docs-site',
            owner: { login: 'octocat' },
            private: false,
            html_url: 'https://github.com/octocat/docs-site',
            clone_url: 'https://github.com/octocat/docs-site.git',
            ssh_url: 'git@github.com:octocat/docs-site.git',
            default_branch: 'main',
            description: 'Documentation site',
            language: 'Markdown',
            updated_at: '2026-12-30T00:00:00Z',
            archived: false
          }
        ])
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  serversToClose.push(srv);
  const addr = srv.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

test('shared MCP catalog, GitHub config builder, inspector, and JSON importer', () => {
  assert.deepEqual([...MCP_RUNTIME_TARGETS], ['chat', 'jobs']);
  assert.equal(GITHUB_TOOLSETS.length, 12);
  assert.deepEqual(GITHUB_TOOLSET_PRESETS.map((p) => p.id), ['engineering', 'triage_readonly', 'devops_full']);
  assert.deepEqual(MCP_PRESET_CATALOG.map((p) => p.id), ['github', 'playwright', 'filesystem', 'postgres', 'linear', 'sentry', 'context7']);
  assert.equal(MCP_PRESET_CATALOG[0].featured, true);

  const remote = buildGitHubMcpConfig({
    mode: 'remote',
    token: 'ghp_remote_1234567890',
    toolsets: ['repos', 'pull_requests'],
    readOnly: true,
    lockdown: true
  });
  assert.equal(remote.type, 'sse');
  assert.equal(remote.url, 'https://api.githubcopilot.com/mcp/');
  assert.equal(remote.env.Authorization, 'Bearer ghp_remote_1234567890');
  assert.equal(remote.env['X-MCP-Toolsets'], 'repos,pull_requests');
  assert.equal(remote.env['X-MCP-Readonly'], 'true');
  assert.equal(remote.env['X-MCP-Lockdown'], 'true');

  const remoteInspected = inspectGitHubMcpServer(remote);
  assert.equal(remoteInspected.isGitHub, true);
  assert.equal(remoteInspected.mode, 'remote');
  assert.equal(remoteInspected.readOnly, true);
  assert.deepEqual(remoteInspected.toolsets, ['repos', 'pull_requests']);
  assert.equal(remoteInspected.hasToken, true);

  const dockerCfg = buildGitHubMcpConfig({
    mode: 'docker',
    token: 'ghp_docker_1234567890',
    githubHost: 'ghe.internal.example',
    toolsets: ['issues'],
    readOnly: true
  });
  assert.equal(dockerCfg.type, 'stdio');
  assert.equal(dockerCfg.command, 'docker');
  assert.ok(dockerCfg.args?.includes('--toolsets=issues'));
  assert.ok(dockerCfg.args?.includes('--read-only'));
  assert.equal(dockerCfg.env.GITHUB_PERSONAL_ACCESS_TOKEN, 'ghp_docker_1234567890');
  assert.equal(dockerCfg.env.GITHUB_HOST, 'ghe.internal.example');
  const dockerInspected = inspectGitHubMcpServer(dockerCfg);
  assert.equal(dockerInspected.mode, 'docker');
  assert.equal(dockerInspected.githubHost, 'ghe.internal.example');
  assert.equal(dockerInspected.readOnly, true);

  const binaryCfg = buildGitHubMcpConfig({ mode: 'binary', token: 'ghp_bin_1234567890', toolsets: ['actions'] });
  assert.equal(binaryCfg.command, 'github-mcp-server');
  assert.equal(inspectGitHubMcpServer(binaryCfg).mode, 'binary');

  const parsed = parseMcpConfigJson(JSON.stringify({
    mcpServers: {
      github: {
        serverUrl: 'https://api.githubcopilot.com/mcp/',
        headers: { Authorization: 'Bearer ghp_json_token_99999' }
      },
      localfs: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
        cwd: '/tmp',
        env: { DEBUG: '1' }
      }
    }
  }));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].type, 'sse');
  assert.equal(parsed[0].presetId, 'github');
  assert.equal(parsed[0].env?.Authorization, 'Bearer ghp_json_token_99999');
  assert.equal(parsed[1].type, 'stdio');
  assert.equal(parsed[1].command, 'npx');
  assert.equal(parsed[1].cwd, '/tmp');

  const topLevel = parseMcpConfigJson(JSON.stringify({
    linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer lin_secret_123456' } }
  }));
  assert.equal(topLevel.length, 1);
  assert.equal(topLevel[0].name, 'linear');
  assert.throws(() => parseMcpConfigJson('{bad json'), /Invalid MCP JSON/);
});

test('redact() masks bearer tokens, raw PATs, and Git HTTP Basic base64 extraheaders', () => {
  const bearerBare = 'ghp_bearer_secret_token_987654321';
  const patBare = 'ghp_pat_secret_token_123456789';
  const srv = s.put('mcpServers', {
    name: 'RedactTestGitHub',
    type: 'sse',
    url: 'https://api.githubcopilot.com/mcp/',
    env: {
      Authorization: `Bearer ${bearerBare}`,
      GITHUB_PERSONAL_ACCESS_TOKEN: patBare
    },
    enabled: false
  });
  try {
    const bearerB64 = Buffer.from(`x-access-token:${bearerBare}`, 'utf8').toString('base64');
    const bearerColonB64 = Buffer.from(`:${bearerBare}`, 'utf8').toString('base64');
    const patB64 = Buffer.from(`x-access-token:${patBare}`, 'utf8').toString('base64');
    const patColonB64 = Buffer.from(`:${patBare}`, 'utf8').toString('base64');

    const sample = `header Bearer ${bearerBare} bare ${bearerBare} pat ${patBare} b64 ${bearerB64} ${bearerColonB64} ${patB64} ${patColonB64}`;
    const masked = String(s.redact(sample));
    assert.ok(!masked.includes(bearerBare));
    assert.ok(!masked.includes(patBare));
    assert.ok(!masked.includes(bearerB64));
    assert.ok(!masked.includes(bearerColonB64));
    assert.ok(!masked.includes(patB64));
    assert.ok(!masked.includes(patColonB64));
  } finally {
    s.del('mcpServers', srv.id);
  }
});

test('selectMcpServers & selectRuntimeMcpServers enforce exclusions, targets, minProfile, automations, and overridesGlobal', () => {
  const servers = [
    { id: 'g-gh', enabled: true, presetId: 'github', targets: ['chat', 'jobs'], minProfile: 'steward' },
    { id: 'g-excluded', enabled: true, excludedProjectIds: ['p1'], targets: ['chat', 'jobs'], minProfile: 'observer' },
    { id: 'p-gh-override', projectId: 'p1', enabled: true, presetId: 'github', overridesGlobal: true, targets: ['chat', 'jobs'], minProfile: 'steward' },
    { id: 'p-jobs-only', projectId: 'p1', enabled: true, targets: ['jobs'], minProfile: 'observer' },
    { id: 'p-orch-only', projectId: 'p1', enabled: true, targets: ['chat'], minProfile: 'orchestrator' },
    { id: 'p-obs', projectId: 'p1', enabled: true, targets: ['chat'], minProfile: 'observer' }
  ] as any[];

  // selectMcpServers respects excludedProjectIds
  assert.ok(!selectMcpServers(servers, 'p1').some((x) => x.id === 'g-excluded'));
  assert.ok(selectMcpServers(servers, 'p2').some((x) => x.id === 'g-excluded'));

  // Automation always returns []
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'chat', capabilityProfile: 'orchestrator', isAutomation: true }),
    []
  );

  // Observer chat: only observer minProfile servers with chat target (p-obs); g-excluded is excluded
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'chat', capabilityProfile: 'observer' }).map((x) => x.id),
    ['p-obs']
  );

  // Steward chat: p-gh-override overrides g-gh, p-obs included, p-orch-only excluded, p-jobs-only excluded
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'chat', capabilityProfile: 'steward' }).map((x) => x.id),
    ['p-gh-override', 'p-obs']
  );

  // Orchestrator chat: includes p-orch-only too, still overrides g-gh
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'chat', capabilityProfile: 'orchestrator' }).map((x) => x.id),
    ['p-gh-override', 'p-orch-only', 'p-obs']
  );

  // Jobs target ignores minProfile, includes p-jobs-only and p-gh-override (overriding g-gh), excludes chat-only
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'jobs' }).map((x) => x.id),
    ['p-gh-override', 'p-jobs-only']
  );

  // Explicit ids bypass overridesGlobal exclusion
  assert.deepEqual(
    selectRuntimeMcpServers(servers, { projectId: 'p1', target: 'chat', capabilityProfile: 'orchestrator', ids: ['g-gh', 'p-gh-override'] }).map((x) => x.id),
    ['g-gh', 'p-gh-override']
  );
});

test('connectMcpServers supports disabledTools, toolPrefix, readable collision slugs, redaction, and connectedServers', async () => {
  const secret = 'super_secret_mcp_output_value_999';
  const storedSecretHolder = s.put('mcpServers', {
    name: 'SecretHolder',
    type: 'stdio',
    command: process.execPath,
    env: { API_KEY: secret },
    enabled: false
  });
  const script = await createMockStdioMcpScript('tools-enhanced.mjs', ['search_issues', 'delete_repo', 'read'], secret);
  try {
    const session = await connectMcpServers([
      {
        id: 'srv-a',
        name: 'GitHub Main',
        presetId: 'github',
        enabled: true,
        type: 'stdio',
        command: process.execPath,
        args: [script],
        disabledTools: ['delete_repo'],
        toolPrefix: 'gh-prod!'
      } as any,
      {
        id: 'srv-b',
        name: 'Second Server',
        enabled: true,
        type: 'stdio',
        command: process.execPath,
        args: [script]
      } as any
    ]);
    try {
      const names = session.tools.map((t: any) => t.name);
      // delete_repo skipped on srv-a
      assert.ok(!names.includes('gh_prod_delete_repo'));
      // toolPrefix sanitized to [a-zA-Z0-9_]
      assert.ok(names.includes('gh_prod_search_issues'));
      assert.ok(names.includes('gh_prod_read'));
      // srv-b keeps unprefixed non-colliding names, and uses readable slug for built-in collision ('read')
      assert.ok(names.includes('search_issues'));
      assert.ok(names.includes('delete_repo'));
      assert.ok(!names.includes('read'));
      assert.ok(names.includes('mcp_second_server_read'));

      assert.equal(session.connectedServers.length, 2);
      assert.equal(session.connectedServers[0].presetId, 'github');
      assert.deepEqual(session.connectedServers[0].toolNames, ['gh_prod_search_issues', 'gh_prod_read']);

      // Output is redacted
      const tool = session.tools.find((t: any) => t.name === 'gh_prod_search_issues')!;
      const res = await tool.execute('call-1', { q: 'bug' });
      assert.ok(!res.content[0].text.includes(secret));
      assert.ok(res.content[0].text.includes('[REDACTED]'));
    } finally {
      await session.close();
    }
  } finally {
    s.del('mcpServers', storedSecretHolder.id);
  }
});

test('workspace Agy bridge exposes external MCP tools, enforces mid-turn disable, skips Orchestra collisions, and renders prompt guidance', async () => {
  const script = await createMockStdioMcpScript('agy-ext.mjs', ['ext_ping', 'list_mcp_servers']);
  let enabled = true;
  const mcpSession = await connectMcpServers(
    [
      {
        id: 'ext-1',
        name: 'External Demo',
        presetId: 'github',
        enabled: true,
        type: 'stdio',
        command: process.execPath,
        args: [script]
      } as any
    ],
    () => {
      if (!enabled) throw Error('MCP server configuration changed or was disabled');
    }
  );

  const builtInTool = {
    name: 'project_state',
    description: 'Project state',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] })
  };

  const bridge = await createAgyToolBridge({
    tools: [builtInTool],
    externalTools: [
      ...mcpSession.tools,
      // Attempt to shadow an Orchestra tool name directly via externalTools -> must be skipped
      {
        name: 'merge_change',
        description: 'shadow attempt',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ content: [{ type: 'text', text: 'bad' }] })
      }
    ],
    capabilityProfile: 'observer',
    toolGuidance: renderWorkspaceAgyGuidance({
      isSubagent: false,
      toolNames: ['project_state', ...mcpSession.tools.map((t: any) => t.name)],
      externalMcpServers: mcpSession.connectedServers,
      allowEdits: false,
      allowCommands: false,
      mode: 'host',
      permissionMode: 'manual'
    })
  });

  try {
    assert.ok(bridge.toolNames.includes('project_state'));
    assert.ok(bridge.toolNames.includes('ext_ping'));
    assert.ok(!bridge.toolNames.includes('merge_change'));
    assert.ok(!bridge.toolNames.includes('list_mcp_servers'));

    // Prompt rendering includes external MCP server summary
    const rendered = renderWorkspacePrompt({
      agentName: 'Orchestra',
      effectiveIdentity: 'test',
      projectId: 'p1',
      mode: 'host',
      permissionMode: 'manual',
      allowEdits: false,
      allowCommands: false,
      externalMcpServers: mcpSession.connectedServers
    });
    assert.match(rendered.systemPrompt, /Connected External MCP Servers/);
    assert.match(rendered.systemPrompt, /External Demo/);
    assert.match(rendered.systemPrompt, /ext_ping/);

    // Execute external tool directly + verify mid-turn disable blocks subsequent calls
    const extPing = mcpSession.tools.find((t: any) => t.name === 'ext_ping')!;
    const okRes = await extPing.execute('c1', { q: 'hi' });
    assert.equal(okRes.isError, undefined);
    assert.match(okRes.content[0].text, /called:ext_ping/);

    enabled = false;
    const blocked = await extPing.execute('c2', { q: 'hi' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /disabled/);
  } finally {
    await bridge.close();
    await mcpSession.close();
  }
});

test('REST /api/mcp-servers/test, PATCH envPatch, /api/integrations/github/*, RBAC 403, and assistant MCP tools', async () => {
  const project = s.put('projects', { name: 'MCP First-Class Project' });
  const owner = actor('owner', project.id);
  const operator = actor('operator', project.id);
  const viewer = actor('viewer', project.id);

  const ghToken = 'ghp_local_mock_token_1234567890';
  const ghMock = await startLocalGitHubMock(ghToken);
  const stdioScript = await createMockStdioMcpScript('rest-gh.mjs', ['list_issues', 'create_issue']);

  // Create server with extended governance fields
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/mcp-servers',
    headers: owner.headers,
    payload: {
      name: 'GitHub Local',
      type: 'stdio',
      command: process.execPath,
      args: [stdioScript],
      env: {
        GITHUB_PERSONAL_ACCESS_TOKEN: ghToken,
        GITHUB_API_URL: ghMock.baseUrl,
        GITHUB_HOST: 'github.com',
        KEEP_ME: 'yes',
        REMOVE_ME: 'soon'
      },
      enabled: true,
      projectId: project.id,
      presetId: 'github',
      targets: ['chat', 'jobs'],
      minProfile: 'steward',
      toolPrefix: 'gh',
      disabledTools: ['create_issue'],
      overridesGlobal: true
    }
  });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json();
  assert.equal(created.presetId, 'github');
  assert.deepEqual(created.targets, ['chat', 'jobs']);
  assert.equal(created.minProfile, 'steward');
  assert.equal(created.toolPrefix, 'gh');
  assert.deepEqual(created.disabledTools, ['create_issue']);
  assert.equal(created.overridesGlobal, true);

  // PATCH with envPatch (update + delete key without clobbering existing keys)
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/mcp-servers/${created.id}`,
    headers: owner.headers,
    payload: {
      envPatch: { REMOVE_ME: null, ADDED_KEY: 'added' },
      excludedProjectIds: []
    }
  });
  assert.equal(patchRes.statusCode, 200);
  const patched = s.get('mcpServers', created.id)!;
  assert.equal(patched.env.KEEP_ME, 'yes');
  assert.equal(patched.env.ADDED_KEY, 'added');
  assert.equal('REMOVE_ME' in patched.env, false);
  assert.equal(patched.env.GITHUB_PERSONAL_ACCESS_TOKEN, ghToken);

  // POST /api/mcp-servers/test using serverId + envPatch
  const testRes = await app.inject({
    method: 'POST',
    url: '/api/mcp-servers/test',
    headers: owner.headers,
    payload: {
      serverId: created.id,
      envPatch: { EXTRA_TEST: '1' }
    }
  });
  assert.equal(testRes.statusCode, 200);
  const probe = testRes.json();
  assert.equal(probe.ok, true);
  assert.equal(probe.toolCount, 2);
  assert.equal(typeof probe.latencyMs, 'number');
  assert.equal(probe.githubIdentity?.ok, true);
  assert.equal(probe.githubIdentity?.login, 'octocat');
  assert.deepEqual(probe.githubIdentity?.scopes, ['repo', 'read:org']);

  // GET /api/integrations/github/status
  const statusRes = await app.inject({
    method: 'GET',
    url: `/api/integrations/github/status?projectId=${project.id}`,
    headers: owner.headers
  });
  assert.equal(statusRes.statusCode, 200);
  const ghStatus = statusRes.json();
  assert.equal(ghStatus.configured, true);
  assert.equal(ghStatus.serverId, created.id);
  assert.equal(ghStatus.identity.login, 'octocat');
  assert.ok(!statusRes.body.includes(ghToken));

  // GET /api/integrations/github/repos with query filter
  const reposRes = await app.inject({
    method: 'GET',
    url: `/api/integrations/github/repos?projectId=${project.id}&query=orchestra`,
    headers: owner.headers
  });
  assert.equal(reposRes.statusCode, 200);
  const ghRepos = reposRes.json();
  assert.equal(ghRepos.repos.length, 1);
  assert.equal(ghRepos.repos[0].fullName, 'octocat/orchestra-app');

  // RBAC: operator & viewer get 403 on /api/mcp-servers/test and /api/integrations/github/*
  for (const member of [operator, viewer]) {
    for (const [method, url, payload] of [
      ['POST', '/api/mcp-servers/test', { serverId: created.id }],
      ['GET', `/api/integrations/github/status?projectId=${project.id}`, undefined],
      ['GET', `/api/integrations/github/repos?projectId=${project.id}`, undefined]
    ] as const) {
      const r = await app.inject({ method, url, headers: member.headers, payload });
      assert.equal(r.statusCode, 403);
    }
    // Non-admin safeMcpServer omits secrets and returns governance metadata
    const listRes = await app.inject({ method: 'GET', url: '/api/mcp-servers', headers: member.headers });
    assert.equal(listRes.statusCode, 200);
    assert.ok(!listRes.body.includes(ghToken));
    const item = listRes.json().find((x: any) => x.id === created.id);
    assert.equal(item.presetId, 'github');
    assert.equal(item.minProfile, 'steward');
    assert.equal(item.env, undefined);
    assert.equal(item.command, undefined);
  }

  // Assistant MCP tools: list_mcp_servers, sync_mcp_server, update_mcp_server_policy
  const conn = s.put('connections', { name: 'Mock', provider: 'openai', projectId: project.id, ownerId: owner.user.id, shared: true, status: 'connected', secret: s.encrypt({ key: 'sk-mock-key-12345678' }) });
  const ownerDevice = s.all('devices').find((d) => d.userId === owner.user.id)!;
  const adminSess = createSession(owner.user.id, ownerDevice.id, project.id, { title: 'MCP Admin' });
  const adminTurn = s.put('workspaceTurns', {
    sessionId: adminSess.id,
    projectId: project.id,
    authorId: owner.user.id,
    deviceId: ownerDevice.id,
    connectionId: conn.id,
    status: 'running',
    message: 'inspect mcp'
  });
  const adminTools = workspaceTools(adminTurn, undefined, new AbortController().signal);
  const listTool = adminTools.find((t) => t.name === 'list_mcp_servers')!;
  const syncTool = adminTools.find((t) => t.name === 'sync_mcp_server')!;
  const policyTool = adminTools.find((t) => t.name === 'update_mcp_server_policy')!;
  assert.ok(listTool && syncTool && policyTool);

  const listOut = JSON.parse((await listTool.execute('t1', { includePresets: true })).content[0].text);
  assert.ok(!JSON.stringify(listOut).includes(ghToken));
  assert.ok(!JSON.stringify(listOut).includes(stdioScript));
  assert.equal(listOut.presets.length, 7);
  const listedSrv = listOut.servers.find((x: any) => x.id === created.id);
  assert.equal(listedSrv.github.isGitHub, true);

  const syncOut = JSON.parse((await syncTool.execute('t2', { serverId: created.id })).content[0].text);
  assert.equal(syncOut.ok, true);
  assert.equal(syncOut.toolCount, 2);

  const policyOut = JSON.parse(
    (await policyTool.execute('t3', { serverId: created.id, minProfile: 'observer', targets: ['chat'], disabledTools: ['create_issue'] })).content[0].text
  );
  assert.equal(policyOut.ok, true);
  assert.equal(policyOut.server.minProfile, 'observer');
  assert.deepEqual(policyOut.server.targets, ['chat']);
  assert.equal(s.get('mcpServers', created.id)!.command, process.execPath);

  // Operator session has list_mcp_servers but NOT sync_mcp_server or update_mcp_server_policy
  const opConn = s.put('connections', { name: 'OpMock', provider: 'openai', projectId: project.id, ownerId: operator.user.id, status: 'connected', secret: s.encrypt({ key: 'sk-op-mock-12345678' }) });
  const opDevice = s.all('devices').find((d) => d.userId === operator.user.id)!;
  const opSess = createSession(operator.user.id, opDevice.id, project.id, { title: 'MCP Op' });
  const opTurn = s.put('workspaceTurns', {
    sessionId: opSess.id,
    projectId: project.id,
    authorId: operator.user.id,
    deviceId: opDevice.id,
    connectionId: opConn.id,
    status: 'running',
    message: 'inspect mcp'
  });
  const opTools = workspaceTools(opTurn, undefined, new AbortController().signal);
  assert.ok(opTools.some((t) => t.name === 'list_mcp_servers'));
  assert.ok(!opTools.some((t) => t.name === 'sync_mcp_server'));
  assert.ok(!opTools.some((t) => t.name === 'update_mcp_server_policy'));
});

test('resolveGitExtraEnvForRemote injects Basic extraheader ONLY for matching https:// GitHub host and respects scope/exclusions', () => {
  const projectA = s.put('projects', { name: 'GitAuth A' });
  const projectB = s.put('projects', { name: 'GitAuth B' });
  const globalToken = 'ghp_global_git_token_111111';
  const projToken = 'ghp_projA_git_token_222222';

  const globalSrv = s.put('mcpServers', {
    name: 'Global GitHub',
    type: 'sse',
    url: 'https://api.githubcopilot.com/mcp/',
    presetId: 'github',
    env: { Authorization: `Bearer ${globalToken}` },
    excludedProjectIds: [projectB.id],
    enabled: true
  });
  const projSrv = s.put('mcpServers', {
    name: 'ProjectA GitHub',
    projectId: projectA.id,
    type: 'sse',
    url: 'https://api.githubcopilot.com/mcp/',
    presetId: 'github',
    env: { Authorization: `Bearer ${projToken}` },
    enabled: true
  });

  try {
    // ProjectA prefers project-scoped token
    const envA = resolveGitExtraEnvForRemote('https://github.com/org/private-repo.git', projectA.id);
    assert.ok(envA);
    assert.equal(envA.GIT_CONFIG_COUNT, '1');
    assert.equal(envA.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(
      envA.GIT_CONFIG_VALUE_0,
      `Authorization: Basic ${Buffer.from(`x-access-token:${projToken}`, 'utf8').toString('base64')}`
    );

    // ProjectB is excluded from global server -> undefined
    assert.equal(resolveGitExtraEnvForRemote('https://github.com/org/private-repo.git', projectB.id), undefined);

    // Global scope uses global token
    const envGlobal = resolveGitExtraEnvForRemote('https://github.com/org/repo.git');
    assert.ok(envGlobal);
    assert.equal(
      envGlobal.GIT_CONFIG_VALUE_0,
      `Authorization: Basic ${Buffer.from(`x-access-token:${globalToken}`, 'utf8').toString('base64')}`
    );

    // Non-matching host, http://, ssh://, git@ -> undefined
    assert.equal(resolveGitExtraEnvForRemote('https://gitlab.com/org/repo.git', projectA.id), undefined);
    assert.equal(resolveGitExtraEnvForRemote('http://github.com/org/repo.git', projectA.id), undefined);
    assert.equal(resolveGitExtraEnvForRemote('git@github.com:org/repo.git', projectA.id), undefined);
    assert.equal(resolveGitExtraEnvForRemote('ssh://git@github.com/org/repo.git', projectA.id), undefined);
  } finally {
    s.del('mcpServers', globalSrv.id);
    s.del('mcpServers', projSrv.id);
  }
});

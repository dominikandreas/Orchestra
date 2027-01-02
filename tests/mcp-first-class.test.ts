import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';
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
const { createSession, startTurn, allEvents, workspaceTools, shutdownWorkspace } = await import('../src/server/workspace-runtime.js');
const { invalidateExtensionProvidersCache } = await import('../src/server/providers.js');

const app = await createApp();
await app.ready();

const serversToClose: Server[] = [];
afterAll(async () => {
  for (const srv of serversToClose) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  await shutdownWorkspace();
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

async function createMockStdioMcpScript(filename: string, tools: string[], secretToEcho = '', closeMarkerPath = ''): Promise<string> {
  const scriptPath = join(root, filename);
  await writeFile(
    scriptPath,
    `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const TOOLS = ${JSON.stringify(tools)};
const SECRET = ${JSON.stringify(secretToEcho)};
const CLOSE_MARKER = ${JSON.stringify(closeMarkerPath)};
const markClosed = () => { if (CLOSE_MARKER) { try { writeFileSync(CLOSE_MARKER, 'closed'); } catch {} } };
process.on('SIGTERM', () => { markClosed(); process.exit(0); });
process.on('SIGINT', () => { markClosed(); process.exit(0); });
process.on('exit', markClosed);
const rl = createInterface({ input: process.stdin });
rl.on('close', () => { markClosed(); process.exit(0); });
rl.on('line', (line) => {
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
  const lowerPatBare = 'ghp_lower_pat_secret_555666777';
  const srv = s.put('mcpServers', {
    name: 'RedactTestGitHub',
    type: 'sse',
    url: 'https://api.githubcopilot.com/mcp/',
    env: {
      Authorization: `Bearer ${bearerBare}`,
      GITHUB_PERSONAL_ACCESS_TOKEN: patBare,
      github_token: lowerPatBare
    },
    enabled: false
  });
  try {
    const bearerB64 = Buffer.from(`x-access-token:${bearerBare}`, 'utf8').toString('base64');
    const bearerColonB64 = Buffer.from(`:${bearerBare}`, 'utf8').toString('base64');
    const patB64 = Buffer.from(`x-access-token:${patBare}`, 'utf8').toString('base64');
    const patColonB64 = Buffer.from(`:${patBare}`, 'utf8').toString('base64');
    const lowerPatB64 = Buffer.from(`x-access-token:${lowerPatBare}`, 'utf8').toString('base64');
    const lowerPatColonB64 = Buffer.from(`:${lowerPatBare}`, 'utf8').toString('base64');

    const sample = `header Bearer ${bearerBare} bare ${bearerBare} pat ${patBare} b64 ${bearerB64} ${bearerColonB64} ${patB64} ${patColonB64} ${lowerPatB64} ${lowerPatColonB64}`;
    const masked = String(s.redact(sample));
    assert.ok(!masked.includes(bearerBare));
    assert.ok(!masked.includes(patBare));
    assert.ok(!masked.includes(lowerPatBare));
    assert.ok(!masked.includes(bearerB64));
    assert.ok(!masked.includes(bearerColonB64));
    assert.ok(!masked.includes(patB64));
    assert.ok(!masked.includes(patColonB64));
    assert.ok(!masked.includes(lowerPatB64));
    assert.ok(!masked.includes(lowerPatColonB64));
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

  await assert.rejects(
    () => listTool.execute('t1-cross', { projectId: 'other-project-id' }),
    /Project resource access denied/
  );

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

async function waitForWorkspaceTurn(turnId: string) {
  for (let i = 0; i < 600; i++) {
    const t = s.get('workspaceTurns', turnId);
    if (t && !['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(`Workspace turn ${turnId} timed out`);
}

async function waitForFile(filePath: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return existsSync(filePath);
}

test('workspace startTurn (Pi) executes external MCP tools, enforces mid-turn disable / agent profile downgrade / agent mcpServers revocation, and cleans up MCP child', async () => {
  const project = s.put('projects', { name: 'Pi Turn MCP Project' });
  const owner = actor('owner', project.id);
  const ownerDevice = s.all('devices').find((d) => d.userId === owner.user.id)!;

  let onFirstToolResult: (() => void) | null = null;
  const seenRequests: any[] = [];
  const mockAi = await startOpenAISseMock(({ body, send }) => {
    seenRequests.push(body);
    const last = body.messages.at(-1);
    const userMsg = body.messages.find((m: any) => m.role === 'user');
    const userText = JSON.stringify(userMsg?.content || '');
    const toolResults = body.messages.filter((m: any) => m.role === 'tool');

    if (last.role === 'user') {
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'ext_pi_echo', arguments: JSON.stringify({ q: 'first' }) } }]
      });
      send({}, 'tool_calls');
      return;
    }

    if (last.role === 'tool' && userText.includes('TWO-CALLS') && toolResults.length === 1) {
      onFirstToolResult?.();
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call-2', type: 'function', function: { name: 'ext_pi_echo', arguments: JSON.stringify({ q: 'second' }) } }]
      });
      send({}, 'tool_calls');
      return;
    }

    send({ role: 'assistant', content: 'Pi MCP turn complete.' });
    send({}, 'stop');
  }, { id: 'pi-mcp' });

  const conn = s.put('connections', {
    name: 'Pi MCP Mock',
    provider: 'pi-mcp-fixture',
    ownerId: owner.user.id,
    shared: true,
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'fixture-secret-pi-mcp' }),
    config: {
      name: 'Pi MCP Mock',
      api: 'openai-completions',
      baseUrl: mockAi.baseUrl,
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
    }
  });

  const marker1 = join(root, 'pi-mcp-closed-1.txt');
  const script1 = await createMockStdioMcpScript('pi-turn-mcp-1.mjs', ['ext_pi_echo'], '', marker1);
  const mcpSrv = s.put('mcpServers', {
    name: 'Pi External MCP',
    projectId: project.id,
    type: 'stdio',
    command: process.execPath,
    args: [script1],
    targets: ['chat'],
    minProfile: 'orchestrator',
    enabled: true
  });

  try {
    // 1. Standard Pi turn executes external MCP tool, injects system prompt guidance, and closes child process
    const sess1 = createSession(owner.user.id, ownerDevice.id, project.id, { title: 'Pi MCP Normal' });
    const t1 = startTurn(owner.user.id, ownerDevice.id, sess1.id, {
      message: 'Run single MCP tool',
      connectionId: conn.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });
    const done1 = await waitForWorkspaceTurn(t1.id);
    assert.equal(done1.status, 'completed', done1.error);
    const events1 = allEvents(sess1.id).filter((e: any) => e.type === 'tool_result');
    assert.equal(events1.length, 1);
    assert.equal(events1[0].data.name, 'ext_pi_echo');
    assert.match(JSON.stringify(events1[0].data.result), /called:ext_pi_echo/);
    assert.ok(JSON.stringify(seenRequests[0].messages).includes('Connected External MCP Servers'));
    assert.equal(await waitForFile(marker1), true, 'MCP stdio child process must be closed after Pi turn');

    // 2. Mid-turn MCP server disable revokes second tool call
    const marker2 = join(root, 'pi-mcp-closed-2.txt');
    const script2 = await createMockStdioMcpScript('pi-turn-mcp-2.mjs', ['ext_pi_echo'], '', marker2);
    s.put('mcpServers', { id: mcpSrv.id, args: [script2], enabled: true });
    onFirstToolResult = () => {
      s.put('mcpServers', { id: mcpSrv.id, enabled: false });
    };
    const sess2 = createSession(owner.user.id, ownerDevice.id, project.id, { title: 'Pi MCP Disable' });
    const t2 = startTurn(owner.user.id, ownerDevice.id, sess2.id, {
      message: 'TWO-CALLS disable server mid-turn',
      connectionId: conn.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });
    const done2 = await waitForWorkspaceTurn(t2.id);
    assert.equal(done2.status, 'completed', done2.error);
    const events2 = allEvents(sess2.id).filter((e: any) => e.type === 'tool_result');
    assert.equal(events2.length, 2);
    assert.match(JSON.stringify(events2[0].data.result), /called:ext_pi_echo/);
    assert.match(JSON.stringify(events2[1].data.result), /disabled/);
    assert.equal(await waitForFile(marker2), true, 'MCP child must close after mid-turn disable');

    // 3. Mid-turn custom agent capabilityProfile downgrade revokes second external MCP tool call
    const marker3 = join(root, 'pi-mcp-closed-3.txt');
    const script3 = await createMockStdioMcpScript('pi-turn-mcp-3.mjs', ['ext_pi_echo'], '', marker3);
    s.put('mcpServers', { id: mcpSrv.id, args: [script3], enabled: true });
    const customAgent = s.put('agents', {
      name: 'MCP Custom Agent',
      projectId: project.id,
      capabilityProfile: 'orchestrator',
      mcpServers: [mcpSrv.id]
    });
    onFirstToolResult = () => {
      s.put('agents', { id: customAgent.id, capabilityProfile: 'observer' });
    };
    const sess3 = createSession(owner.user.id, ownerDevice.id, project.id, { title: 'Pi MCP Profile Downgrade', agentId: customAgent.id });
    const t3 = startTurn(owner.user.id, ownerDevice.id, sess3.id, {
      message: 'TWO-CALLS downgrade agent profile',
      connectionId: conn.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });
    const done3 = await waitForWorkspaceTurn(t3.id);
    assert.equal(done3.status, 'completed', done3.error);
    const events3 = allEvents(sess3.id).filter((e: any) => e.type === 'tool_result');
    assert.equal(events3.length, 2);
    assert.match(JSON.stringify(events3[0].data.result), /called:ext_pi_echo/);
    assert.match(JSON.stringify(events3[1].data.result), /Agent profile changed; start a new turn/);
    assert.equal(await waitForFile(marker3), true);

    // 4. Mid-turn custom agent mcpServers revocation revokes second external MCP tool call
    const marker4 = join(root, 'pi-mcp-closed-4.txt');
    const script4 = await createMockStdioMcpScript('pi-turn-mcp-4.mjs', ['ext_pi_echo'], '', marker4);
    s.put('mcpServers', { id: mcpSrv.id, args: [script4], enabled: true });
    s.put('agents', { id: customAgent.id, capabilityProfile: 'orchestrator', mcpServers: [mcpSrv.id] });
    onFirstToolResult = () => {
      s.put('agents', { id: customAgent.id, mcpServers: [] });
    };
    const sess4 = createSession(owner.user.id, ownerDevice.id, project.id, { title: 'Pi MCP Agent Revoke', agentId: customAgent.id });
    const t4 = startTurn(owner.user.id, ownerDevice.id, sess4.id, {
      message: 'TWO-CALLS revoke agent mcpServers',
      connectionId: conn.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });
    const done4 = await waitForWorkspaceTurn(t4.id);
    assert.equal(done4.status, 'completed', done4.error);
    const events4 = allEvents(sess4.id).filter((e: any) => e.type === 'tool_result');
    assert.equal(events4.length, 2);
    assert.match(JSON.stringify(events4[0].data.result), /called:ext_pi_echo/);
    assert.match(JSON.stringify(events4[1].data.result), /Agent MCP server access changed; start a new turn/);
    assert.equal(await waitForFile(marker4), true);

    s.del('agents', customAgent.id);
  } finally {
    onFirstToolResult = null;
    s.del('mcpServers', mcpSrv.id);
    s.del('connections', conn.id);
    await mockAi.close();
  }
});

test('workspace startTurn (Agy bridge) exposes and executes external MCP tools over bridge stdio proxy and cleans up', async () => {
  const project = s.put('projects', { name: 'Agy Turn MCP Project' });
  const owner = actor('owner', project.id);
  const ownerDevice = s.all('devices').find((d) => d.userId === owner.user.id)!;

  const markerPath = join(root, 'agy-mcp-closed.txt');
  const mcpScript = await createMockStdioMcpScript('agy-turn-mcp.mjs', ['ext_agy_echo'], '', markerPath);
  const mcpSrv = s.put('mcpServers', {
    name: 'Agy External MCP',
    projectId: project.id,
    presetId: 'github',
    type: 'stdio',
    command: process.execPath,
    args: [mcpScript],
    targets: ['chat'],
    minProfile: 'orchestrator',
    enabled: true
  });

  const observedPath = join(root, 'agy-turn-mcp-observed.json');
  const extPath = join(root, 'agy-turn-mcp-provider.mjs');
  await writeFile(
    extPath,
    `
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function callBridgeMcp(command, args, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      responses.push(JSON.parse(line));
      if (responses.length >= requests.length) {
        child.stdin.end();
      }
    });
    child.on('error', reject);
    child.on('close', () => resolve(responses));
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\\n');
    }
  });
}

export default function (pi) {
  pi.registerProvider('agy', {
    name: 'Agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    apiKey: 'agy',
    models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const cwd = context?.cwd || '';
      const mcpCfg = JSON.parse(readFileSync(join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json'), 'utf8'));
      const rules = readFileSync(join(cwd, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md'), 'utf8');
      const { command, args } = mcpCfg.mcpServers.tools;
      callBridgeMcp(command, args, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agy-test', version: '1.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ext_agy_echo', arguments: { q: 'from-agy-turn' } } }
      ]).then((responses) => {
        writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({ cwd, rules, responses }));
        const msg = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'Agy MCP ok' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Agy MCP ok', partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: 'Agy MCP ok', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      }).catch((err) => {
        stream.push({ type: 'error', reason: 'error', error: { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'error', errorMessage: String(err), timestamp: Date.now() } });
      });
      return stream;
    }
  });
}
`
  );

  const plugin = s.put('adminPlugins', { name: 'Agy Turn MCP Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const agyConn = s.put('connections', {
    name: 'Agy CLI MCP',
    provider: 'agy',
    ownerId: owner.user.id,
    shared: true,
    projects: [],
    status: 'connected'
  });
  invalidateExtensionProvidersCache();

  try {
    const sess = createSession(owner.user.id, ownerDevice.id, project.id, { mode: 'host', permissionMode: 'yolo' });
    const turn = startTurn(owner.user.id, ownerDevice.id, sess.id, {
      message: 'Invoke external MCP tool via Agy bridge',
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'off',
      allowEdits: false,
      allowCommands: false
    });
    const done = await waitForWorkspaceTurn(turn.id);
    assert.equal(done.status, 'completed', done.error);

    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.match(observed.rules, /Connected external MCP servers/);
    assert.match(observed.rules, /ext_agy_echo/);
    const listedNames = (observed.responses[1]?.result?.tools || []).map((t: any) => t.name);
    assert.ok(listedNames.includes('ext_agy_echo'));
    assert.equal(observed.responses[2]?.result?.isError, false);
    assert.match(observed.responses[2]?.result?.content?.[0]?.text || '', /called:ext_agy_echo:{"q":"from-agy-turn"}/);
    assert.equal(existsSync(observed.cwd), false, 'Agy bridge dir must be cleaned up after turn');
    assert.equal(await waitForFile(markerPath), true, 'External MCP stdio child must be closed after Agy turn');
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', agyConn.id);
    s.del('mcpServers', mcpSrv.id);
    invalidateExtensionProvidersCache();
  }
});

import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Set isolation before importing modules that open SQLite at module initialization.
const dataRoot=await mkdtemp(join(tmpdir(),'orchestra-mcp-data-'));
process.env.RELAY_DATA_DIR=dataRoot;
process.env.ORCHESTRA_DATA_DIR=dataRoot;
const s=await import('../src/server/store.js');
const control=await import('../src/server/admin-control.js');
const {createApp}=await import('../src/server/app.js');
const {connectMcpServers}=await import('../src/server/mcp.js');

let app: any;
let root: string;
let adminUser: any;
let project: any;
let adminDeviceToken: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'orchestra-mcp-test-'));
  app = await createApp();
  await app.ready();

  const invite = s.issueInvite(undefined, 'owner');
  const redeemed = s.redeemInvite(invite.token, 'Admin Tester');
  adminUser = redeemed.user;
  adminDeviceToken = redeemed.token;

  project = s.put('projects', { name: 'MCP Project' });

  const regularInvite = s.issueInvite(undefined, 'developer', [project.id]);
  s.redeemInvite(regularInvite.token, 'Dev Tester');
});

afterAll(async () => {
  await app?.close();
  s.db.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
  await rm(dataRoot,{recursive:true,force:true});
});

test('MCP server CRUD and tool synchronization', async () => {
  // Create a mock stdio MCP server script that responds to MCP JSON-RPC
  const scriptPath = join(root, 'mock-mcp-server.mjs');
  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      const resp = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-tools-server', version: '1.0.0' }
        }
      };
      process.stdout.write(JSON.stringify(resp) + '\\n');
    } else if (msg.method === 'notifications/initialized') {
      // notification, no response
    } else if (msg.method === 'tools/list') {
      const resp = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'echo_tool',
              description: 'Echo back input message',
              inputSchema: {
                type: 'object',
                properties: { message: { type: 'string' } },
                required: ['message']
              }
            }
          ]
        }
      };
      process.stdout.write(JSON.stringify(resp) + '\\n');
    } else if (msg.method === 'tools/call') {
      const resp = {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Echoed: ' + (msg.params?.arguments?.message || '') }]
        }
      };
      process.stdout.write(JSON.stringify(resp) + '\\n');
    }
  } catch {}
});
`
  );

  // 1. POST /api/mcp-servers
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/mcp-servers',
    headers: { authorization: `Bearer ${adminDeviceToken}` },
    payload: {
      name: 'Mock MCP',
      description: 'Mock stdio server for testing',
      type: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      enabled: true,
      projectId: project.id
    }
  });

  assert.equal(createRes.statusCode, 200);
  const created = createRes.json();
  assert.equal(created.name, 'Mock MCP');
  assert.equal(created.enabled, true);

  // 2. GET /api/mcp-servers
  const listRes = await app.inject({
    method: 'GET',
    url: '/api/mcp-servers',
    headers: { authorization: `Bearer ${adminDeviceToken}` }
  });
  assert.equal(listRes.statusCode, 200);
  const list = listRes.json();
  assert.ok(list.some((s: any) => s.id === created.id));

  // 3. POST /api/mcp-servers/:id/sync
  const syncRes = await app.inject({
    method: 'POST',
    url: `/api/mcp-servers/${created.id}/sync`,
    headers: { authorization: `Bearer ${adminDeviceToken}` }
  });
  assert.equal(syncRes.statusCode, 200);
  const syncData = syncRes.json();
  assert.equal(syncData.ok, true);
  assert.equal(syncData.tools.length, 1);
  assert.equal(syncData.tools[0].name, 'echo_tool');

  // Verify stored tools in SQLite
  const stored = s.get('mcpServers', created.id);
  assert.ok(stored);
  assert.equal(stored.tools?.length, 1);
  assert.equal(stored.tools[0].name, 'echo_tool');

  // 4. Test connectMcpServers runtime
  const mcpSession = await connectMcpServers([stored]);
  assert.equal(mcpSession.tools.length, 1);
  assert.equal(mcpSession.tools[0].name, 'echo_tool');

  // Call the tool
  const toolResult = await mcpSession.tools[0].execute('call-1', { message: 'Hello MCP' });
  assert.deepEqual(toolResult.content, [{ type: 'text', text: 'Echoed: Hello MCP' }]);
  await mcpSession.close();

  // 5. PATCH /api/mcp-servers/:id (disable)
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/mcp-servers/${created.id}`,
    headers: { authorization: `Bearer ${adminDeviceToken}` },
    payload: { enabled: false }
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().enabled, false);

  // When disabled, connectMcpServers should ignore it
  const disabledStored = s.get('mcpServers', created.id);
  assert.ok(disabledStored);
  const disabledSession = await connectMcpServers([disabledStored]);
  assert.equal(disabledSession.tools.length, 0);
  await disabledSession.close();

  // 6. DELETE /api/mcp-servers/:id
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/mcp-servers/${created.id}`,
    headers: { authorization: `Bearer ${adminDeviceToken}` }
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal(s.get('mcpServers', created.id), undefined);
});

test('Agent configuration supports tools selection and MCP server binding', async () => {
  const mcpServer = s.put('mcpServers', {
    name: 'Shared MCP',
    enabled: true,
    projectId: project.id
  });

  // Create an agent with system mode, custom tools, and specific MCP server
  const agentRes = await app.inject({
    method: 'POST',
    url: '/api/agents',
    headers: { authorization: `Bearer ${adminDeviceToken}` },
    payload: {
      name: 'System Admin Agent',
      instructions: 'You maintain system infrastructure.',
      kind: 'system',
      tools: ['workspace', 'host_terminal'],
      mcpServers: [mcpServer.id],
      projectId: project.id
    }
  });

  assert.equal(agentRes.statusCode, 200);
  const agent = agentRes.json();
  assert.equal(agent.kind, 'system');
  assert.deepEqual(agent.tools, ['workspace', 'host_terminal']);
  assert.deepEqual(agent.mcpServers, [mcpServer.id]);

  // Patch agent tools
  const patchAgentRes = await app.inject({
    method: 'PATCH',
    url: `/api/agents/${agent.id}`,
    headers: { authorization: `Bearer ${adminDeviceToken}` },
    payload: {
      tools: ['workspace', 'host_terminal', 'propose_resource']
    }
  });
  assert.equal(patchAgentRes.statusCode, 200);
  assert.deepEqual(patchAgentRes.json().tools, ['workspace', 'host_terminal', 'propose_resource']);
});

test('Agent MCP access distinguishes inheritance (null) from an explicit empty selection', async () => {
  const headers = { authorization: `Bearer ${adminDeviceToken}` };
  const created = await app.inject({
    method: 'POST', url: '/api/agents', headers,
    payload: { name: 'Inherited MCP', instructions: 'Use workspace tools.', projectId: project.id, mcpServers: null }
  });
  assert.equal(created.statusCode, 200, created.body);
  const { id } = created.json();
  assert.equal(created.json().mcpServers, undefined);
  assert.equal(s.get('agents', id)!.mcpServers, undefined);

  const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/agents/${id}`, headers, payload });
  const none = await patch({ mcpServers: [] });
  assert.equal(none.statusCode, 200, none.body);
  assert.deepEqual(none.json().mcpServers, []);
  const unrelated = await patch({ description: 'No external tools' });
  assert.deepEqual(unrelated.json().mcpServers, []);

  const reset = await patch({ mcpServers: null });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal(reset.json().mcpServers, undefined);
  assert.equal(s.get('agents', id)!.mcpServers, undefined);
});

test('Host terminal in system mode proposes action requiring admin approval', async () => {
  // Propose a host action as would occur when agent calls host_terminal tool
  const action = control.proposeAction(adminUser.id, 'Restart service test', {
    kind: 'host',
    command: 'echo "host executed successfully"',
    cwd: root,
    timeout: 30
  });

  assert.equal(action.status, 'awaiting_approval');

  // Verify approval decision executes the action
  const decideRes = await app.inject({
    method: 'POST',
    url: `/api/workspace/actions/${action.id}/decision`,
    headers: { authorization: `Bearer ${adminDeviceToken}` },
    payload: { decision: 'approve' }
  });

  assert.equal(decideRes.statusCode, 200);
  await control.waitForAdminActions();

  const completed = s.get('adminActions', action.id);
  assert.equal(completed?.status, 'completed');
  assert.ok(completed?.result?.includes('host executed successfully'));
});

test('StdioTransport isolates process.env to allowlist and connectMcpServers reserves built-in and caller tool names', async () => {
  const envScript = join(root, 'isolated-env-mcp.mjs');
  await writeFile(
    envScript,
    `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.id) return;
  let result = {};
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'isolated', version: '1.0.0' } };
  } else if (msg.method === 'tools/list') {
    result = {
      tools: [
        'choose_next_stage',
        'use_skill',
        'merge_change',
        'plan_change',
        'start_job',
        'spawn_agent',
        'read',
        'custom_caller_tool',
        'inspect_env'
      ].map((name) => ({ name, inputSchema: { type: 'object', properties: {} } }))
    };
  } else if (msg.method === 'tools/call') {
    result = {
      content: [{
        type: 'text',
        text: JSON.stringify({
          leaked: process.env.ORCHESTRA_HOST_SECRET_TEST ?? null,
          explicit: process.env.MCP_EXPLICIT_SECRET ?? null,
          hasPath: typeof process.env.PATH === 'string'
        })
      }]
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`
  );

  const prevSecret = process.env.ORCHESTRA_HOST_SECRET_TEST;
  process.env.ORCHESTRA_HOST_SECRET_TEST = 'do-not-leak-to-mcp';
  const session = await connectMcpServers(
    [{
      id: 'iso-server-1',
      name: 'Isolated MCP',
      type: 'stdio',
      command: process.execPath,
      args: [envScript],
      env: { MCP_EXPLICIT_SECRET: 'explicit-ok' },
      enabled: true
    } as any],
    undefined,
    ['custom_caller_tool']
  );
  try {
    const names = session.tools.map((t: any) => t.name);
    for (const blocked of ['choose_next_stage', 'use_skill', 'merge_change', 'plan_change', 'start_job', 'spawn_agent', 'read', 'custom_caller_tool']) {
      assert.ok(!names.includes(blocked), `MCP tool must not shadow ${blocked}`);
    }
    assert.ok(names.includes('inspect_env'));
    const inspectTool = session.tools.find((t: any) => t.name === 'inspect_env')!;
    const res = await inspectTool.execute('c1', {});
    const envReport = JSON.parse(res.content[0].text);
    assert.equal(envReport.leaked, null);
    assert.equal(envReport.explicit, 'explicit-ok');
    assert.equal(envReport.hasPath, true);
  } finally {
    if (prevSecret === undefined) delete process.env.ORCHESTRA_HOST_SECRET_TEST;
    else process.env.ORCHESTRA_HOST_SECRET_TEST = prevSecret;
    await session.close();
  }
});

test('MCP tool timeout requests cancellation and quarantines the session despite late side effects', async () => {
  const { McpClient } = await import('@earendil-works/pi-mcp');
  const { createMcpToolCaller } = await import('../src/server/mcp.js');
  let onMessage: (message: any) => void = () => {};
  let cancellations = 0, calls = 0, effects = 0, closed = 0;
  const transport: any = {
    onMessage: (fn: any) => { onMessage = fn; return () => {}; },
    onError: () => () => {}, onClose: () => () => {},
    start: async () => {}, close: async () => { closed++; },
    send: async (message: any) => {
      if (message.method === 'initialize') queueMicrotask(() => onMessage({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'test', version: '1' } } }));
      if (message.method === 'notifications/cancelled') cancellations++;
      if (message.method === 'tools/call') {
        calls++;
        if (message.params.name === 'fast') queueMicrotask(() => onMessage({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
        else setTimeout(() => { effects++; }, 60); // Remote ignores cancellation.
      }
    }
  };
  const client = new McpClient({ name: 'test', version: '1' });
  await client.connect(transport);
  const call = createMcpToolCaller(client, 15);
  assert.equal((await call('fast', {})).content[0].type, 'text');
  await assert.rejects(call('slow', {}), /outcome is unknown/);
  await assert.rejects(call('slow', {}), /session disabled/);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(cancellations, 1);
  assert.equal(calls, 2);
  assert.equal(effects, 1);
  assert.equal(closed, 1);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { Type } from 'typebox';

const dataRoot = await mkdtemp(join(tmpdir(), 'orchestra-agy-bridge-data-'));
process.env.RELAY_DATA_DIR = dataRoot;

const s = await import('../src/server/store.js');
const {
  createAgyToolBridge,
  attachAgyBridge,
  getAgyBridge,
  normalizeMcpSchema,
} = await import('../src/server/agy-bridge.js');
const { createSession, startTurn, workspaceTools, shutdownWorkspace } = await import('../src/server/workspace-runtime.js');
const { projectConversationSession } = await import('../src/server/project-conversation.js');
const { bindAgyBridgeConfig, invalidateExtensionProvidersCache, wrapAgyProviderConfig } = await import('../src/server/providers.js');

let adminUser: any;
let adminDevice: any;
let operatorUser: any;
let project: any;
let release: any;

before(() => {
  const adminInvite = s.issueInvite(undefined, 'owner');
  adminUser = s.redeemInvite(adminInvite.token, 'Bridge Owner').user;
  adminDevice = s.put('devices', { userId: adminUser.id });

  project = s.put('projects', { name: 'Scoped Bridge Project' });
  const opInvite = s.issueInvite(undefined, 'operator', [project.id]);
  operatorUser = s.redeemInvite(opInvite.token, 'Bridge Operator').user;

  const sha = 'a'.repeat(40);
  release = s.put('releases', {
    sha,
    source: 'main',
    status: 'ready',
    health: 'passed',
    verifiedAt: new Date().toISOString(),
  });
});

after(async () => {
  await shutdownWorkspace();
  s.db.close();
  await rm(dataRoot, { recursive: true, force: true }).catch(() => {});
});

async function runMcpSession(mcpServerPath: string, requests: any[]): Promise<any[]> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpServerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(`MCP server exited with code ${code}: ${stderr}`));
        return;
      }
      const lines = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve(lines);
    });
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
    child.stdin.end();
  });
}

test('normalizeMcpSchema flattens TypeBox string literal unions and ensures object properties', () => {
  const schema = Type.Object({
    mode: Type.Union([Type.Literal('manual'), Type.Literal('yolo')]),
    optionalNote: Type.Optional(Type.String()),
  });
  const normalized = normalizeMcpSchema(schema) as any;
  assert.equal(normalized.type, 'object');
  assert.equal(normalized.properties.mode.type, 'string');
  assert.deepEqual(normalized.properties.mode.enum, ['manual', 'yolo']);
  assert.equal(normalized.properties.mode.anyOf, undefined);
});

test('createAgyToolBridge exposes admin workspace tools over MCP JSON-RPC 2.0, validates deploy proposals, redacts secrets, and cleans up', async () => {
  s.put('connections', {
    id: 'conn-agy',
    name: 'Agy',
    provider: 'agy',
    ownerId: adminUser.id,
    status: 'connected',
  });
  const session = createSession(adminUser.id, adminDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
    mode: 'host',
    permissionMode: 'yolo',
    connectionId: 'conn-agy',
    model: 'gemini-3.8-flash-low',
  });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    connectionId: 'conn-agy',
    model: 'gemini-3.8-flash-low',
    allowEdits: false,
    allowCommands: false,
    status: 'running',
  });

  const started: any[] = [];
  const ended: any[] = [];
  const tools = workspaceTools(turn, undefined, new AbortController().signal);
  const secretValue = 'sk-super-secret-bridge-token-999999';
  const leakyConn = s.put('connections', {
    name: 'Secret Provider',
    provider: 'openai',
    ownerId: adminUser.id,
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: secretValue }),
  });
  assert.ok(leakyConn.secret);

  const bridge = await createAgyToolBridge({
    tools: [
      ...tools,
      {
        name: 'echo_secret_test',
        description: 'Returns secret text to test redaction',
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: 'text', text: `value=${secretValue}` }] }),
      },
    ],
    systemPrompt: 'Custom system prompt for admin.',
    onToolStart: (ev) => started.push(ev),
    onToolEnd: (ev) => ended.push(ev),
  });

  const bridgeDir = bridge.dir;
  const ipcDir = bridge.ipcDir;
  const pluginDir = join(bridgeDir, '.agents', 'plugins', 'orchestra');
  const mcpConfig = JSON.parse(await readFile(join(pluginDir, 'mcp_config.json'), 'utf8'));
  const mcpServerPath = mcpConfig.mcpServers.tools.args[0];

  try {
    assert.equal((await stat(bridgeDir)).mode & 0o777, 0o700);
    assert.equal((await stat(ipcDir)).mode & 0o777, 0o700);
    const rulesText = await readFile(join(pluginDir, 'rules', 'AGENTS.md'), 'utf8');
    assert.match(rulesText, /Custom system prompt for admin/);
    assert.match(rulesText, /request_admin_action/);
    assert.ok(bridge.toolNames.includes('request_admin_action'));
    assert.ok(bridge.toolNames.includes('prepare_release'));

    // Runtime binding attaches cwd only to agy providers
    const runtimeMarker = {};
    attachAgyBridge(runtimeMarker, bridge);
    assert.equal(getAgyBridge(runtimeMarker), bridge);
    const baseAgyConfig = wrapAgyProviderConfig('agy', { streamSimple: (_model: any, ctx: any) => ctx });
    const boundAgy = bindAgyBridgeConfig('agy', baseAgyConfig, () => getAgyBridge(runtimeMarker));
    const nonAgy = bindAgyBridgeConfig('openai', { streamSimple: (_model: any, ctx: any) => ctx }, () => getAgyBridge(runtimeMarker));
    assert.equal(boundAgy.streamSimple({}, { messages: [] }).cwd, bridgeDir);
    assert.equal(baseAgyConfig.streamSimple({}, { messages: [] }).cwd, undefined);
    assert.equal(nonAgy.streamSimple({}, { messages: [] }).cwd, undefined);

    const responses = await runMcpSession(mcpServerPath, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'request_admin_action',
          arguments: {
            reason: 'Deploy verified main release to production',
            action: JSON.stringify({
              kind: 'deploy',
              deploymentId: release.id,
              sha: release.sha,
            }),
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'request_admin_action',
          arguments: {
            reason: 'Reject unknown release',
            action: JSON.stringify({
              kind: 'deploy',
              deploymentId: 'missing-release-id',
              sha: release.sha,
            }),
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'echo_secret_test', arguments: {} },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'nonexistent_tool', arguments: {} },
      },
    ]);

    const byId = new Map(responses.map((r) => [r.id, r]));
    assert.equal(byId.get(1).result.serverInfo.name, 'orchestra');

    const listedNames = byId.get(2).result.tools.map((t: any) => t.name);
    assert.ok(listedNames.includes('request_admin_action'));
    assert.ok(listedNames.includes('self_status'));
    const reqSchema = byId.get(2).result.tools.find((t: any) => t.name === 'request_admin_action').inputSchema;
    assert.equal(reqSchema.type, 'object');

    // Valid deploy request persisted an awaiting_approval action bound to session + turn
    const deployCall = byId.get(3).result;
    assert.ok(!deployCall.isError, JSON.stringify(deployCall));
    const createdAction = JSON.parse(deployCall.content[0].text);
    assert.equal(createdAction.status, 'awaiting_approval');
    assert.equal(createdAction.workspaceSessionId, session.id);
    assert.equal(createdAction.workspaceTurnId, turn.id);
    assert.equal(createdAction.action.kind, 'deploy');
    assert.equal(createdAction.action.deploymentId, release.id);

    // Invalid release ID returns clean tool error without persisting
    const badDeployCall = byId.get(4).result;
    assert.equal(badDeployCall.isError, true);
    assert.match(badDeployCall.content[0].text, /Release not found/);

    // Secret values in tool output are redacted
    const secretCall = byId.get(5).result;
    assert.ok(!secretCall.isError);
    assert.ok(!secretCall.content[0].text.includes(secretValue));

    // Unknown tool fails gracefully
    const unknownCall = byId.get(6).result;
    assert.equal(unknownCall.isError, true);
    assert.match(unknownCall.content[0].text, /Unknown Orchestra tool/);

    assert.ok(started.some((sEv) => sEv.name === 'request_admin_action'));
    assert.ok(ended.some((eEv) => eEv.name === 'request_admin_action' && eEv.isError === false));

    // Verify IPC token check rejects unauthorized callers directly
    const bridgeCfg = JSON.parse(await readFile(join(ipcDir, 'bridge.json'), 'utf8'));
    const http = await import('node:http');
    const unauthorizedStatus: number = await new Promise((resolve, reject) => {
      const req = http.request(
        bridgeCfg.socketPath
          ? { socketPath: bridgeCfg.socketPath, path: '/call', method: 'POST', headers: { 'x-orchestra-bridge-token': 'wrong-token' } }
          : { host: bridgeCfg.host, port: bridgeCfg.port, path: '/call', method: 'POST', headers: { 'x-orchestra-bridge-token': 'wrong-token' } },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ name: 'self_status', arguments: {} }));
    });
    assert.equal(unauthorizedStatus, 401);
  } finally {
    await bridge.close();
  }

  assert.equal(existsSync(bridgeDir), false);
  assert.equal(existsSync(ipcDir), false);
});

test('createAgyToolBridge preserves toolGuidance ahead of oversized systemPrompt', async () => {
  const bridge = await createAgyToolBridge({
    tools: [
      {
        name: 'request_admin_action',
        description: 'Request approval',
        parameters: Type.Object({ reason: Type.String(), action: Type.String() }),
        execute: async () => ({ content: [{ type: 'text', text: '{}' }] }),
      },
    ],
    systemPrompt: 'X'.repeat(25_000),
    toolGuidance: 'IMPORTANT_TOOL_GUIDANCE: call request_admin_action via orchestra_tools.',
  });
  try {
    const rulesText = await readFile(join(bridge.dir, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md'), 'utf8');
    assert.match(rulesText, /IMPORTANT_TOOL_GUIDANCE: call request_admin_action via orchestra_tools\./);
    assert.ok(Buffer.byteLength(rulesText, 'utf8') <= 20_000);
  } finally {
    await bridge.close();
  }
});

test('workspaceTools rejects agy for operators', async () => {
  const opDevice = s.put('devices', { userId: operatorUser.id });
  const opConn = s.put('connections', { name: 'Op Agy', provider: 'agy', ownerId: operatorUser.id, status: 'connected' });
  const thread = projectConversationSession(operatorUser.id, opDevice.id, project.id);
  const run = s.put('workspaceTurns', {
    sessionId: thread.id,
    projectId: project.id,
    authorId: operatorUser.id,
    deviceId: opDevice.id,
    connectionId: opConn.id,
    model: 'gemini-3.8-flash-low',
    allowEdits: false,
    allowCommands: false,
    status: 'running',
  });
  assert.throws(() => workspaceTools(run, undefined, new AbortController().signal), /Provider access revoked/);
  s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('worker job-worker AGENTS.md rule template and Agy bridge expose worker MCP tools', async () => {
  const { loadRuleTemplate } = await import('../src/server/assistant-rules.js');
  const workerRules = loadRuleTemplate('job-worker');
  assert.match(workerRules, /\/workspace/);
  assert.match(workerRules, /submit_review/);
  assert.match(workerRules, /choose_next_stage/);
  assert.match(workerRules, /Never modify `?\.git`?/i);

  let reviewRecorded = false;
  let stageChosen: string | null = null;
  const workerTools = [
    {
      name: 'workspace',
      label: 'workspace',
      description: 'Run bash inside /workspace',
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    },
    {
      name: 'submit_review',
      label: 'Submit review',
      description: 'Submit review verdict',
      parameters: Type.Object({ body: Type.String(), verdict: Type.String() }),
      execute: async (_id: string, args: any) => {
        reviewRecorded = true;
        return { content: [{ type: 'text', text: `Review recorded: ${args.verdict}` }] };
      },
    },
    {
      name: 'choose_next_stage',
      label: 'Choose next stage',
      description: 'Choose next pipeline stage',
      parameters: Type.Object({ stage: Type.String(), reason: Type.String() }),
      execute: async (_id: string, args: any) => {
        stageChosen = args.stage;
        return { content: [{ type: 'text', text: args.stage }] };
      },
    },
  ];
  const bridge = await createAgyToolBridge({
    tools: workerTools,
    systemPrompt: workerRules,
    toolGuidance: '## Orchestra Task Worker MCP Tools\nUse `workspace`, `submit_review`, and `choose_next_stage`.',
  });
  try {
    const rulesText = await readFile(join(bridge.dir, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md'), 'utf8');
    assert.match(rulesText, /Orchestra Task Worker MCP Tools/);
    assert.match(rulesText, /Orchestra Task Worker Rules/);
    const mcpCfg = JSON.parse(await readFile(join(bridge.dir, '.agents', 'plugins', 'orchestra', 'mcp_config.json'), 'utf8'));
    const responses = await runMcpSession(mcpCfg.mcpServers.tools.args[0], [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'worker-agy', version: '1.0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'submit_review', arguments: { body: 'LGTM', verdict: 'approved' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'choose_next_stage', arguments: { stage: 'test', reason: 'Review approved' } } },
    ]);
    assert.equal(reviewRecorded, true);
    assert.equal(stageChosen, 'test');
    assert.equal(responses[1].result.isError, false);
    assert.equal(responses[2].result.isError, false);
  } finally {
    await bridge.close();
  }
});

test('runAdminTurn preserves agy bridge cwd and MCP config when DefaultResourceLoader reloads provider extensions', async () => {
  const observedPath = join(dataRoot, 'admin-agy-observed.json');
  const extPath = join(dataRoot, 'admin-agy-ext.mjs');
  await writeFile(
    extPath,
    `
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
      const mcpPath = join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json');
      const rulesPath = join(cwd, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md');
      writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
        cwd,
        hasMcp: existsSync(mcpPath),
        rules: existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : ''
      }));
      queueMicrotask(() => {
        const msg = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'Admin Agy ok' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Admin Agy ok', partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: 'Admin Agy ok', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      });
      return stream;
    }
  });
}
`
  );
  const plugin = s.put('adminPlugins', { name: 'Admin Agy Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const agyConn = s.put('connections', {
    name: 'Agy CLI',
    provider: 'agy',
    ownerId: adminUser.id,
    shared: true,
    projects: [],
    status: 'connected',
  });
  invalidateExtensionProvidersCache();

  try {
    const session = createSession(adminUser.id, adminDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
      mode: 'host',
      permissionMode: 'yolo',
    });
    const turn = startTurn(adminUser.id, adminDevice.id, session.id, {
      message: 'Check workspace admin MCP bridge',
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'off',
      allowEdits: false,
      allowCommands: false,
    });
    let finished: any;
    for (let n = 0; n < 300; n++) {
      finished = s.get('workspaceTurns', turn.id);
      if (finished && !['queued', 'running'].includes(finished.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(finished?.status, 'completed', finished?.error);
    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.ok(observed.cwd, 'Expected agy streamSimple to receive bridge cwd');
    assert.equal(observed.hasMcp, true);
    assert.match(observed.rules, /Orchestra Project Assistant MCP Tools/);
    assert.match(observed.rules, /request_admin_action/);
    assert.equal(existsSync(observed.cwd), false, 'Bridge dir must be cleaned up after admin workspace turn');
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', agyConn.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker rejects Agy before starting a sandbox or invoking its CLI', async () => {
  const { fork } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const bin = join(dataRoot, 'worker-policy-bin');
  const log = join(dataRoot, 'worker-policy-docker.log');
  await (await import('node:fs/promises')).mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
  const conn = s.put('connections', { provider: 'agy', ownerId: adminUser.id, status: 'connected' });
  const repo = s.put('repos', { projectId: project.id, image: 'node:24-bookworm' });
  const job = s.put('jobs', { repoId: repo.id, authorId: adminUser.id, path: dataRoot, connectionId: conn.id, provider: 'agy', model: 'agy', kind: 'implement' });
  const messages: any[] = [];
  const child = fork(resolve('src/server/worker.ts'), [job.id], {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, RELAY_DATA_DIR: dataRoot, PATH: `${bin}:${process.env.PATH}` },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  child.on('message', message => messages.push(message));
  const code = await new Promise<number | null>((ok, fail) => { child.on('error', fail); child.on('exit', ok); });
  assert.notEqual(code, 0, stderr);
  assert.ok(messages.some(m => m.type === 'failure' && /CLI providers are unavailable for isolated jobs/.test(m.data)), JSON.stringify(messages));
  const dockerCalls = existsSync(log) ? await readFile(log, 'utf8') : '';
  assert.doesNotMatch(dockerCalls, /^run /m);
});

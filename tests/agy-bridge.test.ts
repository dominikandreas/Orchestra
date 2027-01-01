import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { Type } from 'typebox';

const dataRoot = await mkdtemp(join(tmpdir(), 'orchestra-agy-bridge-data-'));
process.env.RELAY_DATA_DIR = dataRoot;
process.env.ORCHESTRA_DATA_DIR = dataRoot;

const s = await import('../src/server/store.js');
const {
  createAgyToolBridge,
  materializeAgyContextImages,
  attachAgyBridge,
  getAgyBridge,
  normalizeMcpSchema,
} = await import('../src/server/agy-bridge.js');
const { createSession, startTurn, workspaceTools, shutdownWorkspace } = await import('../src/server/workspace-runtime.js');
const { projectConversationSession } = await import('../src/server/project-conversation.js');
const { bindAgyBridgeConfig, invalidateExtensionProvidersCache, wrapAgyProviderConfig, isCliModel } = await import('../src/server/providers.js');

let adminUser: any;
let adminDevice: any;
let operatorUser: any;
let project: any;
let release: any;

beforeAll(() => {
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

afterAll(async () => {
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

function image(data = 'YWJj', mimeType = 'image/png') {
  return { type: 'image' as const, data, mimeType };
}

test('Agy materializes private, deduplicated image files only in the CLI context', async () => {
  const dir = await mkdtemp(join(dataRoot, 'images-'));
  const attachments = join(dir, 'attachments');
  const content = [image(), image('data:image/jpeg;base64,YWJj', 'image/jpeg'), image('YWJj', 'image/webp'), image('YWJj', 'image/jpg'), image('YWJj', '../../unsafe')];
  const context = { messages: [{ role: 'user', content }] };
  const original = structuredClone(context);
  const result: any = materializeAgyContextImages(context, dir);
  const blocks = result.messages[0].content;
  assert.deepEqual(context, original);
  assert.deepEqual(blocks.slice(0, content.length), content);
  assert.equal(blocks.length, content.length + 3);
  assert.equal((await stat(attachments)).mode & 0o777, 0o700);
  const names = await readdir(attachments);
  assert.equal(names.length, 3);
  for (const [i, ext] of ['png', 'jpg', 'webp'].entries()) {
    const path = join(attachments, names.find(n => n.endsWith('.' + ext))!);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await readFile(path, 'utf8'), 'abc');
    const note = blocks[content.length + i];
    assert.equal(note.type, 'text');
    assert.ok(note.text.startsWith('[Attached image ') && note.text.includes(path) && note.text.includes('read_file'));
  }
  assert.equal(materializeAgyContextImages(result, dir), result);
  assert.deepEqual(materializeAgyContextImages(context, dir), result);
});

test('Agy skips invalid payloads, fails closed before writes, and prioritizes newest images', async () => {
  const dir = await mkdtemp(join(dataRoot, 'limits-'));
  const invalid = { messages: [{ content: ['', 'A', 'YQ=', '###', 'data:image/png;base64,', 'A'.repeat(28_000_000)].map(d => image(d)) }] };
  assert.equal(materializeAgyContextImages(invalid, dir), invalid);
  const plain = { messages: [{ content: 'hello' }] };
  assert.equal(materializeAgyContextImages(plain, dir), plain);
  const latest = { role: 'user', content: [image()] };
  const deny = () => { throw Error('revoked'); };
  const bound = bindAgyBridgeConfig('agy', { stream: (...args: any[]) => args, streamSimple: (...args: any[]) => args }, () => ({ dir, authorize: deny }));
  for (const fn of [bound.stream, bound.streamSimple]) assert.throws(() => fn({}, { messages: [latest] }), /revoked/);
  assert.deepEqual(await readdir(dir), []);
  const older = Array.from({ length: 24 }, (_, i) => ({ content: [image(Buffer.from([i]).toString('base64'))] }));
  const result = materializeAgyContextImages({ messages: [...older, latest] }, dir);
  assert.equal(result.messages[0], older[0]);
  assert.equal(result.messages.at(-1)?.content.length, 2);
  assert.equal((await readdir(join(dir, 'attachments'))).length, 24);
});

test('Agy counts existing attachments toward the turn byte limit across streams', async () => {
  const dir = await mkdtemp(join(dataRoot, 'bytes-'));
  const attachments = join(dir, 'attachments');
  const first = { messages: [{ content: [image()] }] };
  materializeAgyContextImages(first, dir);
  const [name] = await readdir(attachments);
  // Simulate prior disk usage without allocating 60 MiB of test payloads.
  await truncate(join(attachments, name), 60 * 1024 * 1024 - 2);
  const next = { messages: [{ content: [image('ZGVm')] }] };
  assert.equal(materializeAgyContextImages(next, dir), next);
  assert.deepEqual(await readdir(attachments), [name]);
});

test('both Agy streams budget older history without losing the latest attachment and close removes it', async () => {
  const bridge = await createAgyToolBridge({ tools: [] });
  const echo = (_model: any, context: any) => context;
  const bound = bindAgyBridgeConfig('agy', { stream: echo, streamSimple: echo }, () => bridge);
  const dir = join(bridge.dir, 'attachments');
  try {
    for (const fn of [bound.stream, bound.streamSimple]) {
      const ctx = fn({}, { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200_000) }] }, { role: 'user', content: [image()] }] });
      assert.equal(ctx.cwd, bridge.dir);
      assert.ok(JSON.stringify(ctx.messages).length < 150_000);
      const files = await readdir(dir);
      assert.equal(files.length, 1);
      assert.ok(ctx.messages.at(-1).content.at(-1).text.includes(join(dir, files[0])));
    }
  } finally {
    await bridge.close();
  }
  assert.equal(existsSync(dir), false);
});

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
    for (const name of ['project_metrics','workspace_metrics','list_sessions','inspect_session']) assert.ok(bridge.toolNames.includes(name));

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
  const thread = projectConversationSession(operatorUser.id, opDevice.id, project.id, undefined, true);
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
      const note = context.messages.at(-1).content.find(b => b.text?.startsWith("[Attached image "))?.text;
      const attachment = note?.split(": ")[1].split(" —")[0];
      writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
        cwd,
        attachment, bytes: attachment && readFileSync(attachment).toString("base64"),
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
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const turn = startTurn(adminUser.id, adminDevice.id, session.id, {
      message: 'Check workspace admin MCP bridge',
      images: [image(png)],
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'off',
      allowEdits: false,
      allowCommands: false,
    });
    let finished: any;
    for (let n = 0; n < 900; n++) {
      finished = s.get('workspaceTurns', turn.id);
      if (finished && !['queued', 'running'].includes(finished.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(finished?.status, 'completed', finished?.error);
    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.ok(observed.cwd, 'Expected agy streamSimple to receive bridge cwd');
    assert.equal(join(observed.cwd, "attachments", observed.attachment.split("/").at(-1)), observed.attachment);
    assert.equal(observed.bytes, png);
    assert.equal(existsSync(observed.attachment), false);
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

async function createFakeDocker(binDir: string, logPath: string, onInspectSnippet = '', onRunSnippet = '') {
  await mkdir(binDir, { recursive: true });
  await writeFile(
    join(binDir, 'docker'),
    `#!/bin/sh
echo "$*" >> '${logPath}'
cmd="$1"
shift || true
case "$cmd" in
  run)
${onRunSnippet ? `    ${onRunSnippet}\n` : ''}    ;;
  inspect)
${onInspectSnippet ? `    ${onInspectSnippet}\n` : ''}    echo '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}'
    ;;
  exec)
    echo "sandbox-exec-ok"
    ;;
esac
`,
    { mode: 0o755 }
  );
}

async function startWorkerChild(jobId: string, binDir: string) {
  const { fork } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const messages: any[] = [];
  const child = fork(resolve('src/server/worker.ts'), [jobId], {
    env: {
      ...process.env,
      ORCHESTRA_DATA_DIR: dataRoot,
      RELAY_DATA_DIR: dataRoot,
      PATH: `${binDir}:${process.env.PATH}`,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  let exited = false;
  let exitCode: number | null = null;
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => messages.push(message));
  const exitPromise = new Promise<{ code: number | null; messages: any[]; stderr: string }>((ok, fail) => {
    child.on('error', (err) => { exited = true; fail(err); });
    child.on('exit', (code) => { exited = true; exitCode = code; ok({ code, messages, stderr }); });
  });
  return {
    child,
    messages,
    getStderr: () => stderr,
    hasExited: () => exited,
    getExitCode: () => exitCode,
    waitExit: () => exitPromise,
  };
}

async function runWorkerChild(jobId: string, binDir: string) {
  const { waitExit } = await startWorkerChild(jobId, binDir);
  return await waitExit();
}

async function writeMockWorkerCliExtension(
  extPath: string,
  opts: {
    providerId: string;
    baseUrl: string;
    api: string;
    modelId: string;
    modelBaseUrl?: string;
    modelApi?: string;
    invokedMarkerPath?: string;
    observedPath?: string;
    demoteUserId?: string;
    disconnectConnectionId?: string;
    callWorkspace?: boolean;
    hangUntilAbort?: boolean;
    replyText?: string;
  }
) {
  const dbPath = join(dataRoot, 'relay.sqlite');
  const replyText = opts.replyText || 'Admin worker CLI ok';
  const modelBaseUrl = opts.modelBaseUrl || opts.baseUrl;
  const modelApi = opts.modelApi || opts.api;
  await writeFile(
    extPath,
    `
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

let streamCount = 0;

function callMcpWorkspace(serverPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !stdout.trim()) {
        reject(new Error('MCP server exited ' + code + ': ' + stderr));
        return;
      }
      const lines = stdout.split('\\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
      resolve(lines);
    });
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mock-agy', version: '1.0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace', arguments: { command: 'echo hello-from-sandbox' } } },
    ];
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\\n');
    child.stdin.end();
  });
}

export default function (pi) {
  pi.registerProvider(${JSON.stringify(opts.providerId)}, {
    name: ${JSON.stringify(opts.providerId)},
    baseUrl: ${JSON.stringify(opts.baseUrl)},
    api: ${JSON.stringify(opts.api)},
    apiKey: 'mock-cli-key',
    models: [{ id: ${JSON.stringify(opts.modelId)}, name: ${JSON.stringify(opts.modelId)}, baseUrl: ${JSON.stringify(modelBaseUrl)}, api: ${JSON.stringify(modelApi)}, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      streamCount += 1;
      if (${JSON.stringify(Boolean(opts.invokedMarkerPath))}) {
        writeFileSync(${JSON.stringify(opts.invokedMarkerPath || '')}, String(streamCount));
      }
      (async () => {
        const cwd = context?.cwd || '';
        const mcpPath = join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json');
        const rulesPath = join(cwd, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md');
        if (${JSON.stringify(Boolean(opts.demoteUserId))}) {
          const db = new Database(${JSON.stringify(dbPath)});
          const row = db.prepare("SELECT data FROM records WHERE kind = 'users' AND id = ?").get(${JSON.stringify(opts.demoteUserId || '')});
          if (row) {
            const parsed = JSON.parse(row.data);
            parsed.role = 'operator';
            db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('users',?,?)").run(${JSON.stringify(opts.demoteUserId || '')}, JSON.stringify(parsed));
          }
          db.close();
        }
        if (${JSON.stringify(Boolean(opts.disconnectConnectionId))}) {
          const db = new Database(${JSON.stringify(dbPath)});
          const row = db.prepare("SELECT data FROM records WHERE kind = 'connections' AND id = ?").get(${JSON.stringify(opts.disconnectConnectionId || '')});
          if (row) {
            const parsed = JSON.parse(row.data);
            parsed.status = 'disconnected';
            db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('connections',?,?)").run(${JSON.stringify(opts.disconnectConnectionId || '')}, JSON.stringify(parsed));
          }
          db.close();
        }
        let workspaceResult = null;
        if (${JSON.stringify(Boolean(opts.callWorkspace))} && existsSync(mcpPath)) {
          const mcpCfg = JSON.parse(readFileSync(mcpPath, 'utf8'));
          const responses = await callMcpWorkspace(mcpCfg.mcpServers.tools.args[0]);
          workspaceResult = responses.find((r) => r.id === 2)?.result || null;
        }
        if (${JSON.stringify(Boolean(opts.observedPath))}) {
          const target = ${JSON.stringify(opts.observedPath || '')};
          const tmp = target + '.tmp-' + process.pid;
          writeFileSync(tmp, JSON.stringify({
            cwd,
            hasMcp: existsSync(mcpPath),
            rules: existsSync(rulesPath) ? readFileSync(rulesPath, 'utf8') : '',
            workspaceResult,
            streamCount,
          }));
          renameSync(tmp, target);
        }
        if (${JSON.stringify(Boolean(opts.hangUntilAbort))}) {
          await new Promise((resolveWait) => {
            const sig = options?.signal;
            if (sig?.aborted) { resolveWait(); return; }
            const timer = setTimeout(resolveWait, 30000);
            timer.unref?.();
            sig?.addEventListener('abort', () => { clearTimeout(timer); resolveWait(); }, { once: true });
          });
          if (options?.signal?.aborted) {
            throw new Error('Aborted');
          }
        }
        const msg = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: 'text', text: ${JSON.stringify(replyText)} }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: ${JSON.stringify(replyText)}, partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: ${JSON.stringify(replyText)}, partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      })().catch((err) => {
        const errMsg = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'error',
          errorMessage: String(err),
          timestamp: Date.now(),
        };
        stream.push({ type: 'error', reason: 'error', error: errMsg });
      });
      return stream;
    },
  });
}
`
  );
}

test('isolated worker rejects Agy and custom CLI providers for operators before starting a sandbox or invoking the CLI', async () => {
  const bin = join(dataRoot, 'worker-operator-policy-bin');
  const log = join(dataRoot, 'worker-operator-policy-docker.log');
  await createFakeDocker(bin, log);

  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });

  // 1. Operator with an Agy connection is rejected via usable()/admin check before runtime or docker run
  const opAgyConn = s.put('connections', { provider: 'agy', ownerId: operatorUser.id, status: 'connected' });
  const opAgyJob = s.put('jobs', {
    repoId: repo.id,
    authorId: operatorUser.id,
    path: dataRoot,
    connectionId: opAgyConn.id,
    provider: 'agy',
    model: 'gemini-4-hydrogen',
    kind: 'implement',
  });
  const agyRes = await runWorkerChild(opAgyJob.id, bin);
  assert.notEqual(agyRes.code, 0, agyRes.stderr);
  assert.ok(
    agyRes.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
    JSON.stringify(agyRes.messages)
  );

  // 2. Operator with a custom CLI provider registered by an enabled extension is rejected before sandbox or CLI invocation
  const customCliExt = join(dataRoot, 'worker-custom-cli-ext.mjs');
  const cliInvokedMarker = join(dataRoot, 'worker-custom-cli-invoked.txt');
  await writeMockWorkerCliExtension(customCliExt, {
    providerId: 'custom-cli',
    baseUrl: 'cli:custom-cli',
    api: 'agy-runner',
    modelId: 'custom-cli-model',
    invokedMarkerPath: cliInvokedMarker,
  });
  const plugin = s.put('adminPlugins', { name: 'Custom CLI Fixture', kind: 'extension', status: 'enabled', path: customCliExt });
  try {
    const opCustomConn = s.put('connections', { provider: 'custom-cli', ownerId: operatorUser.id, status: 'connected' });
    const opCustomJob = s.put('jobs', {
      repoId: repo.id,
      authorId: operatorUser.id,
      path: dataRoot,
      connectionId: opCustomConn.id,
      provider: 'custom-cli',
      model: 'custom-cli-model',
      kind: 'implement',
    });
    const customRes = await runWorkerChild(opCustomJob.id, bin);
    assert.notEqual(customRes.code, 0, customRes.stderr);
    assert.ok(
      customRes.messages.some((m) => m.type === 'failure' && /CLI providers are unavailable for isolated jobs/.test(m.data)),
      JSON.stringify(customRes.messages)
    );
    assert.equal(existsSync(cliInvokedMarker), false, 'Custom CLI provider must never be invoked for non-admins');
  } finally {
    s.del('adminPlugins', plugin.id);
    invalidateExtensionProvidersCache();
  }

  const dockerCalls = existsSync(log) ? await readFile(log, 'utf8') : '';
  assert.doesNotMatch(dockerCalls, /^run /m);
});

test('isolated worker fails closed when CLI job author is disabled or demoted before or mid-setup', async () => {
  const binPre = join(dataRoot, 'worker-demoted-pre-bin');
  const logPre = join(dataRoot, 'worker-demoted-pre-docker.log');
  await createFakeDocker(binPre, logPre);

  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const extPath = join(dataRoot, 'worker-demote-ext.mjs');
  const cliInvokedMarker = join(dataRoot, 'worker-demote-cli-invoked.txt');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    modelId: 'gemini-4-hydrogen',
    invokedMarkerPath: cliInvokedMarker,
  });
  const plugin = s.put('adminPlugins', { name: 'Demote Agy Fixture', kind: 'extension', status: 'enabled', path: extPath });

  try {
    // Disabled admin fails before sandbox
    const disabledInvite = s.issueInvite(undefined, 'owner');
    const disabledUser = s.redeemInvite(disabledInvite.token, 'Disabled Admin').user;
    s.put('users', { id: disabledUser.id, disabled: true });
    const disabledConn = s.put('connections', { provider: 'agy', ownerId: disabledUser.id, status: 'connected' });
    const disabledJob = s.put('jobs', {
      repoId: repo.id,
      authorId: disabledUser.id,
      path: dataRoot,
      connectionId: disabledConn.id,
      provider: 'agy',
      model: 'gemini-4-hydrogen',
      kind: 'implement',
    });
    const disabledRes = await runWorkerChild(disabledJob.id, binPre);
    assert.notEqual(disabledRes.code, 0, disabledRes.stderr);
    assert.ok(
      disabledRes.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
      JSON.stringify(disabledRes.messages)
    );

    // Demoted admin fails before sandbox
    const preDemotedInvite = s.issueInvite(undefined, 'owner');
    const preDemotedUser = s.redeemInvite(preDemotedInvite.token, 'Pre-Demoted Admin').user;
    s.put('users', { id: preDemotedUser.id, role: 'operator' });
    const preDemotedConn = s.put('connections', { provider: 'agy', ownerId: preDemotedUser.id, status: 'connected' });
    const preDemotedJob = s.put('jobs', {
      repoId: repo.id,
      authorId: preDemotedUser.id,
      path: dataRoot,
      connectionId: preDemotedConn.id,
      provider: 'agy',
      model: 'gemini-4-hydrogen',
      kind: 'implement',
    });
    const preDemotedRes = await runWorkerChild(preDemotedJob.id, binPre);
    assert.notEqual(preDemotedRes.code, 0, preDemotedRes.stderr);
    assert.ok(
      preDemotedRes.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
      JSON.stringify(preDemotedRes.messages)
    );
    const preDockerCalls = existsSync(logPre) ? await readFile(logPre, 'utf8') : '';
    assert.doesNotMatch(preDockerCalls, /^run /m);

    // Mid-setup demotion during startSandbox fails closed after startSandbox and cleans up container without invoking CLI
    const midInvite = s.issueInvite(undefined, 'owner');
    const midUser = s.redeemInvite(midInvite.token, 'Mid-Demoted Admin').user;
    const midConn = s.put('connections', { provider: 'agy', ownerId: midUser.id, status: 'connected' });
    const midWorkspace = join(dataRoot, 'worker-mid-demote-ws');
    await mkdir(midWorkspace, { recursive: true });
    const midJob = s.put('jobs', {
      repoId: repo.id,
      authorId: midUser.id,
      path: midWorkspace,
      connectionId: midConn.id,
      provider: 'agy',
      model: 'gemini-4-hydrogen',
      kind: 'implement',
    });
    const binMid = join(dataRoot, 'worker-demoted-mid-bin');
    const logMid = join(dataRoot, 'worker-demoted-mid-docker.log');
    const dbPath = join(dataRoot, 'relay.sqlite');
    const midDemoteScript = join(dataRoot, 'worker-mid-demote.mjs');
    await writeFile(
      midDemoteScript,
      `import { Database } from 'bun:sqlite';
const db = new Database(${JSON.stringify(dbPath)});
const row = db.prepare("SELECT data FROM records WHERE kind = 'users' AND id = ?").get(${JSON.stringify(midUser.id)});
const parsed = JSON.parse(row.data);
parsed.role = 'operator';
db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('users',?,?)").run(${JSON.stringify(midUser.id)}, JSON.stringify(parsed));
db.close();
`
    );
    await createFakeDocker(
      binMid,
      logMid,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(midDemoteScript)}`
    );
    const midRes = await runWorkerChild(midJob.id, binMid);
    assert.notEqual(midRes.code, 0, midRes.stderr);
    assert.ok(
      midRes.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
      JSON.stringify(midRes.messages)
    );
    assert.equal(existsSync(cliInvokedMarker), false, 'CLI must not be invoked if author is demoted during startSandbox');
    const midDockerCalls = existsSync(logMid) ? await readFile(logMid, 'utf8') : '';
    assert.match(midDockerCalls, /^run /m);
    assert.match(midDockerCalls, /^rm -f /m);

    // Mid-execution demotion inside workspace exec callback fails closed without calling docker exec or subsequent streamSimple calls
    const execDemoteInvite = s.issueInvite(undefined, 'owner');
    const execDemoteUser = s.redeemInvite(execDemoteInvite.token, 'Exec-Demoted Admin').user;
    const execDemoteConn = s.put('connections', { provider: 'agy', ownerId: execDemoteUser.id, status: 'connected' });
    const execDemoteObserved = join(dataRoot, 'worker-exec-demote-observed.json');
    const execDemoteExt = join(dataRoot, 'worker-exec-demote-ext.mjs');
    await writeMockWorkerCliExtension(execDemoteExt, {
      providerId: 'agy',
      baseUrl: 'cli:agy',
      api: 'agy-runner',
      modelId: 'gemini-4-hydrogen',
      observedPath: execDemoteObserved,
      demoteUserId: execDemoteUser.id,
      callWorkspace: true,
    });
    s.del('adminPlugins', plugin.id);
    const execPlugin = s.put('adminPlugins', { name: 'Exec Demote Agy Fixture', kind: 'extension', status: 'enabled', path: execDemoteExt });
    try {
      const binExec = join(dataRoot, 'worker-demoted-exec-bin');
      const logExec = join(dataRoot, 'worker-demoted-exec-docker.log');
      await createFakeDocker(binExec, logExec);
      const execJob = s.put('jobs', {
        repoId: repo.id,
        authorId: execDemoteUser.id,
        path: midWorkspace,
        connectionId: execDemoteConn.id,
        provider: 'agy',
        model: 'gemini-4-hydrogen',
        kind: 'implement',
        pipelineMode: 'adaptive',
        pipelineId: 'pipe-exec-demote',
        pipelineStage: 'implement',
      });
      const execRes = await runWorkerChild(execJob.id, binExec);
      assert.notEqual(execRes.code, 0, `${execRes.stderr}\n${JSON.stringify(execRes.messages)}`);
      assert.ok(
        execRes.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
        JSON.stringify(execRes.messages)
      );
      const observed = JSON.parse(await readFile(execDemoteObserved, 'utf8'));
      assert.equal(observed.workspaceResult?.isError, true);
      assert.match(observed.workspaceResult?.content?.[0]?.text || '', /Job owner or provider access was revoked/);
      assert.equal(observed.streamCount, 1, 'Subsequent streamSimple / choose_next_stage calls must not be invoked after demotion');
      assert.equal(existsSync(observed.cwd), false, 'Bridge dir must be cleaned up after mid-execution demotion');
      const execDockerCalls = existsSync(logExec) ? await readFile(logExec, 'utf8') : '';
      assert.doesNotMatch(execDockerCalls, /^exec /m);
      assert.match(execDockerCalls, /^rm -f /m);
    } finally {
      s.del('adminPlugins', execPlugin.id);
    }
  } finally {
    if (s.get('adminPlugins', plugin.id)) s.del('adminPlugins', plugin.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker allows active admin Agy job, starts sandbox, routes through agyBridge, and completes cleanly', async () => {
  const bin = join(dataRoot, 'worker-admin-agy-bin');
  const log = join(dataRoot, 'worker-admin-agy-docker.log');
  await createFakeDocker(bin, log);

  const observedPath = join(dataRoot, 'worker-admin-agy-observed.json');
  const extPath = join(dataRoot, 'worker-admin-agy-ext.mjs');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    modelId: 'gemini-4-hydrogen',
    observedPath,
    callWorkspace: true,
    replyText: 'Admin worker Agy ok',
  });
  const plugin = s.put('adminPlugins', { name: 'Worker Admin Agy Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const conn = s.put('connections', { provider: 'agy', ownerId: adminUser.id, status: 'connected' });
  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const workspaceDir = join(dataRoot, 'worker-admin-agy-ws');
  await mkdir(workspaceDir, { recursive: true });
  const job = s.put('jobs', {
    repoId: repo.id,
    authorId: adminUser.id,
    path: workspaceDir,
    connectionId: conn.id,
    provider: 'agy',
    model: 'gemini-4-hydrogen',
    kind: 'implement',
    prompt: 'Verify worker Agy bridge and sandbox',
  });

  try {
    const res = await runWorkerChild(job.id, bin);
    assert.equal(res.code, 0, `${res.stderr}\n${JSON.stringify(res.messages)}`);
    assert.ok(res.messages.some((m) => m.type === 'notice' && m.data === 'Isolated workspace ready'), JSON.stringify(res.messages));
    assert.ok(res.messages.some((m) => m.type === 'tool' && m.data?.name === 'workspace'), JSON.stringify(res.messages));
    assert.ok(res.messages.some((m) => m.type === 'tool_result' && m.data?.name === 'workspace' && m.data?.isError === false), JSON.stringify(res.messages));
    assert.ok(res.messages.some((m) => m.type === 'result' && m.data === 'Admin worker Agy ok'), JSON.stringify(res.messages));

    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.ok(observed.cwd, 'Expected agy streamSimple to receive bridge cwd');
    assert.equal(observed.hasMcp, true);
    assert.match(observed.rules, /Orchestra Task Worker Rules/);
    assert.match(observed.rules, /Orchestra Task Worker MCP Tools/);
    assert.equal(observed.workspaceResult?.isError, false);
    assert.match(observed.workspaceResult?.content?.[0]?.text || '', /sandbox-exec-ok/);
    assert.equal(existsSync(observed.cwd), false, 'Bridge dir must be cleaned up after worker exits');

    const dockerCalls = await readFile(log, 'utf8');
    assert.match(dockerCalls, /^run /m);
    assert.match(dockerCalls, /^inspect /m);
    assert.match(dockerCalls, /^exec /m);
    assert.match(dockerCalls, /^rm -f /m);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', conn.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker enforces isCliModel(model) fallback for https providers resolving cli: or agy-runner models', async () => {
  assert.equal(isCliModel({ baseUrl: 'cli:custom', api: 'openai-completions' }), true);
  assert.equal(isCliModel({ baseUrl: 'https://example.test', api: 'agy-runner' }), true);
  assert.equal(isCliModel({ baseUrl: 'https://example.test', api: 'openai-completions' }), false);

  const bin = join(dataRoot, 'worker-cli-model-fallback-bin');
  const log = join(dataRoot, 'worker-cli-model-fallback-docker.log');
  await createFakeDocker(bin, log);

  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const extPath = join(dataRoot, 'worker-cli-model-fallback-ext.mjs');
  const markerPath = join(dataRoot, 'worker-cli-model-fallback-invoked.txt');
  const observedPath = join(dataRoot, 'worker-cli-model-fallback-observed.json');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'https-mixed-cli',
    baseUrl: 'https://example.test',
    api: 'agy-runner',
    modelId: 'mixed-cli-model',
    modelBaseUrl: 'cli:custom',
    modelApi: 'agy-runner',
    invokedMarkerPath: markerPath,
    observedPath,
    replyText: 'Fallback CLI model admin ok',
  });
  const plugin = s.put('adminPlugins', { name: 'Mixed CLI Model Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const opConn = s.put('connections', { provider: 'https-mixed-cli', ownerId: operatorUser.id, status: 'connected' });
  const admConn = s.put('connections', { provider: 'https-mixed-cli', ownerId: adminUser.id, status: 'connected' });
  const workspaceDir = join(dataRoot, 'worker-cli-model-fallback-ws');
  await mkdir(workspaceDir, { recursive: true });

  try {
    const opJob = s.put('jobs', {
      repoId: repo.id,
      authorId: operatorUser.id,
      path: workspaceDir,
      connectionId: opConn.id,
      provider: 'https-mixed-cli',
      model: 'mixed-cli-model',
      kind: 'implement',
    });
    const opRes = await runWorkerChild(opJob.id, bin);
    assert.notEqual(opRes.code, 0, opRes.stderr);
    assert.ok(
      opRes.messages.some((m) => m.type === 'failure' && /CLI providers are unavailable for isolated jobs/.test(m.data)),
      JSON.stringify(opRes.messages)
    );
    assert.equal(existsSync(markerPath), false, 'CLI model must never be invoked for operator');
    const opDockerCalls = existsSync(log) ? await readFile(log, 'utf8') : '';
    assert.doesNotMatch(opDockerCalls, /^run /m);

    const admJob = s.put('jobs', {
      repoId: repo.id,
      authorId: adminUser.id,
      path: workspaceDir,
      connectionId: admConn.id,
      provider: 'https-mixed-cli',
      model: 'mixed-cli-model',
      kind: 'implement',
      prompt: 'Verify fallback CLI model for admin',
    });
    const admRes = await runWorkerChild(admJob.id, bin);
    assert.equal(admRes.code, 0, `${admRes.stderr}\n${JSON.stringify(admRes.messages)}`);
    assert.ok(admRes.messages.some((m) => m.type === 'result' && m.data === 'Fallback CLI model admin ok'), JSON.stringify(admRes.messages));
    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.equal(existsSync(observed.cwd), false);
    const admDockerCalls = await readFile(log, 'utf8');
    assert.match(admDockerCalls, /^run /m);
    assert.match(admDockerCalls, /^rm -f /m);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', opConn.id);
    s.del('connections', admConn.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker fails closed when connection is disconnected between startSandbox and createAgyToolBridge', async () => {
  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const extPath = join(dataRoot, 'worker-midsetup-conn-ext.mjs');
  const invokedMarker = join(dataRoot, 'worker-midsetup-conn-invoked.txt');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    modelId: 'gemini-4-hydrogen',
    invokedMarkerPath: invokedMarker,
  });
  const plugin = s.put('adminPlugins', { name: 'Mid-Setup Conn Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const invite = s.issueInvite(undefined, 'owner');
  const user = s.redeemInvite(invite.token, 'Mid-Setup Conn Admin').user;
  const conn = s.put('connections', { provider: 'agy', ownerId: user.id, status: 'connected' });
  const workspaceDir = join(dataRoot, 'worker-midsetup-conn-ws');
  await mkdir(workspaceDir, { recursive: true });
  const job = s.put('jobs', {
    repoId: repo.id,
    authorId: user.id,
    path: workspaceDir,
    connectionId: conn.id,
    provider: 'agy',
    model: 'gemini-4-hydrogen',
    kind: 'implement',
  });

  const dbPath = join(dataRoot, 'relay.sqlite');
  const disconnectScript = join(dataRoot, 'worker-midsetup-disconnect.mjs');
  await writeFile(
    disconnectScript,
    `import { Database } from 'bun:sqlite';
const db = new Database(${JSON.stringify(dbPath)});
const row = db.prepare("SELECT data FROM records WHERE kind = 'connections' AND id = ?").get(${JSON.stringify(conn.id)});
const parsed = JSON.parse(row.data);
parsed.status = 'disconnected';
db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('connections',?,?)").run(${JSON.stringify(conn.id)}, JSON.stringify(parsed));
db.close();
`
  );

  const bin = join(dataRoot, 'worker-midsetup-conn-bin');
  const log = join(dataRoot, 'worker-midsetup-conn-docker.log');
  await createFakeDocker(
    bin,
    log,
    '',
    `${JSON.stringify(process.execPath)} ${JSON.stringify(disconnectScript)}`
  );

  try {
    const res = await runWorkerChild(job.id, bin);
    assert.notEqual(res.code, 0, res.stderr);
    assert.ok(
      res.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
      JSON.stringify(res.messages)
    );
    assert.equal(existsSync(invokedMarker), false, 'streamSimple must never be invoked after mid-setup connection revocation');
    const dockerCalls = await readFile(log, 'utf8');
    assert.match(dockerCalls, /^run /m);
    assert.match(dockerCalls, /^rm -f /m);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', conn.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker fails closed when connection is disconnected mid-execution', async () => {
  const bin = join(dataRoot, 'worker-midexec-conn-bin');
  const log = join(dataRoot, 'worker-midexec-conn-docker.log');
  await createFakeDocker(bin, log);

  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const invite = s.issueInvite(undefined, 'owner');
  const user = s.redeemInvite(invite.token, 'Mid-Exec Conn Admin').user;
  const conn = s.put('connections', { provider: 'agy', ownerId: user.id, status: 'connected' });
  const observedPath = join(dataRoot, 'worker-midexec-conn-observed.json');
  const extPath = join(dataRoot, 'worker-midexec-conn-ext.mjs');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    modelId: 'gemini-4-hydrogen',
    observedPath,
    disconnectConnectionId: conn.id,
    callWorkspace: true,
  });
  const plugin = s.put('adminPlugins', { name: 'Mid-Exec Conn Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const workspaceDir = join(dataRoot, 'worker-midexec-conn-ws');
  await mkdir(workspaceDir, { recursive: true });
  const job = s.put('jobs', {
    repoId: repo.id,
    authorId: user.id,
    path: workspaceDir,
    connectionId: conn.id,
    provider: 'agy',
    model: 'gemini-4-hydrogen',
    kind: 'implement',
    pipelineMode: 'adaptive',
    pipelineId: 'pipe-midexec-conn',
    pipelineStage: 'implement',
  });

  try {
    const res = await runWorkerChild(job.id, bin);
    assert.notEqual(res.code, 0, `${res.stderr}\n${JSON.stringify(res.messages)}`);
    assert.ok(
      res.messages.some((m) => m.type === 'failure' && /Job owner or provider access was revoked/.test(m.data)),
      JSON.stringify(res.messages)
    );
    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.equal(observed.workspaceResult?.isError, true);
    assert.match(observed.workspaceResult?.content?.[0]?.text || '', /Job owner or provider access was revoked/);
    assert.equal(observed.streamCount, 1, 'Subsequent streamSimple calls must not run after connection revocation');
    assert.equal(existsSync(observed.cwd), false, 'Bridge dir must be cleaned up');
    const dockerCalls = await readFile(log, 'utf8');
    assert.doesNotMatch(dockerCalls, /^exec /m);
    assert.match(dockerCalls, /^rm -f /m);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', conn.id);
    invalidateExtensionProvidersCache();
  }
});

test('isolated worker cleans up agyBridge and docker container before exiting 0 on cancel message', async () => {
  const bin = join(dataRoot, 'worker-cancel-agy-bin');
  const log = join(dataRoot, 'worker-cancel-agy-docker.log');
  await createFakeDocker(bin, log);

  const repo = s.put('repos', { projectId: project.id, image: 'oven/bun:1.4.5-debian' });
  const conn = s.put('connections', { provider: 'agy', ownerId: adminUser.id, status: 'connected' });
  const observedPath = join(dataRoot, 'worker-cancel-agy-observed.json');
  const extPath = join(dataRoot, 'worker-cancel-agy-ext.mjs');
  await writeMockWorkerCliExtension(extPath, {
    providerId: 'agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    modelId: 'gemini-4-hydrogen',
    observedPath,
    hangUntilAbort: true,
  });
  const plugin = s.put('adminPlugins', { name: 'Cancel Agy Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const workspaceDir = join(dataRoot, 'worker-cancel-agy-ws');
  await mkdir(workspaceDir, { recursive: true });
  const job = s.put('jobs', {
    repoId: repo.id,
    authorId: adminUser.id,
    path: workspaceDir,
    connectionId: conn.id,
    provider: 'agy',
    model: 'gemini-4-hydrogen',
    kind: 'implement',
    prompt: 'Hang until cancel message arrives',
  });

  let workerChild: Awaited<ReturnType<typeof startWorkerChild>> | undefined;
  try {
    workerChild = await startWorkerChild(job.id, bin);
    const { child, messages, waitExit, getStderr, hasExited, getExitCode } = workerChild;
    let observed: any = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (existsSync(observedPath)) {
        observed = JSON.parse(await readFile(observedPath, 'utf8'));
        break;
      }
      if (hasExited()) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      observed?.cwd,
      `Expected worker to write observedPath before cancel (exited=${hasExited()} code=${getExitCode()} stderr=${getStderr()} messages=${JSON.stringify(messages)})`
    );
    assert.equal(existsSync(observed.cwd), true, 'Bridge dir should exist while worker is running');

    child.send({ type: 'cancel' });
    const res = await waitExit();
    assert.equal(res.code, 0, `${res.stderr}\n${JSON.stringify(res.messages)}`);
    assert.equal(existsSync(observed.cwd), false, 'agyBridge dir must be removed before cancel exits');
    const dockerCalls = await readFile(log, 'utf8');
    assert.match(dockerCalls, /^run /m);
    assert.match(dockerCalls, /^rm -f /m);
  } finally {
    if (workerChild && !workerChild.hasExited()) {
      try { workerChild.child.kill('SIGKILL'); } catch {}
      await workerChild.waitExit().catch(() => {});
    }
    s.del('adminPlugins', plugin.id);
    s.del('connections', conn.id);
    invalidateExtensionProvidersCache();
  }
});

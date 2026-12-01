import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const root = await mkdtemp(join(tmpdir(), 'orchestra-ws-hardening-'));
process.env.RELAY_DATA_DIR = join(root, 'data');

const s = await import('../src/server/store.js');
const d = await import('../src/server/workspace-data.js');
const w = await import('../src/server/workspace-runtime.js');
const g = await import('../src/server/git.js');
const { createApp } = await import('../src/server/app.js');

const originalPath = process.env.PATH || '';
let app: any;
let owner: any, ownerDevice: any, ownerToken: string;
let project: any, repo: any, scope: any, connection: any;

const server = http.createServer(async (req, res) => {
  for await (const _ of req) {}
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    `data: ${JSON.stringify({
      id: 'ws-harden',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Turn completed cleanly.' }, finish_reason: 'stop' }]
    })}\n\n`
  );
  res.end('data: [DONE]\n\n');
});

async function waitTurn(id: string) {
  for (let n = 0; n < 250; n++) {
    const t = s.get('workspaceTurns', id);
    if (t && !['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(`Turn timed out: ${id}`);
}

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  app = await createApp();
  owner = s.put('users', { name: 'Owner', role: 'owner', projects: [] });
  ownerToken = s.token();
  ownerDevice = s.put('devices', { userId: owner.id, name: 'Test Browser', hash: s.hash(ownerToken) });
  project = s.put('projects', { name: 'Hardening Project', description: 'Tests' });

  const src = join(root, 'repo-src');
  await mkdir(src, { recursive: true });
  await g.command('git', ['init', '-b', 'main', src]);
  await g.git(src, 'config', 'user.name', 'Test');
  await g.git(src, 'config', 'user.email', 'test@local');
  await writeFile(join(src, 'README.md'), '# Hardening\n');
  await g.git(src, 'add', '.');
  await g.git(src, 'commit', '-m', 'init');
  repo = await g.importRepository(src, 'Hardening Repo', project.id);
  scope = d.mapRepositories(project.id)[0];

  connection = s.put('connections', {
    name: 'Fixture',
    provider: 'harden-fixture',
    ownerId: owner.id,
    shared: true,
    projects: [project.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'harden-key' }),
    config: {
      name: 'Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1`,
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          contextWindow: 32000,
          maxTokens: 2048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ]
    }
  });
  await app.ready();
});

after(async () => {
  process.env.PATH = originalPath;
  w.resetSandboxAvailabilityCacheForTest();
  await w.shutdownWorkspace().catch(() => {});
  if (app?.close) await app.close().catch(() => {});
  await new Promise<void>((r) => server.close(() => r()));
  try { s.db.close(); } catch {}
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

test('Ephemeral kinds do not increment storeRevision while still emitting eventBus change', () => {
  const revBefore = s.storeRevision();
  const seen: any[] = [];
  const onChange = (ev: any) => seen.push(ev);
  s.eventBus.on('change', onChange);
  try {
    for (const [kind, entry] of [
      ['locks', { id: 'lock-1', owner: 'o', expires: Date.now() + 10000 }],
      ['triggers', { id: 'trig-1', active: true }],
      ['workspaceLeases', { id: 'lease-1', root: '/tmp/x', turnId: 't-1' }],
      ['workspaceProcesses', { id: 'proc-1', turnId: 't-1', pid: 12345 }],
      ['workspaceMigrations', { id: 'mig-1', version: 1 }]
    ] as const) {
      s.put(kind, entry as any);
      assert.equal(s.storeRevision(), revBefore, `${kind} put must not increment storeRevision`);
      s.del(kind, entry.id);
      assert.equal(s.storeRevision(), revBefore, `${kind} del must not increment storeRevision`);
    }
    assert.equal(seen.length, 10, 'All ephemeral puts/dels must still emit eventBus change');
  } finally {
    s.eventBus.off('change', onChange);
  }
});

test('sandboxAvailability caches within 30s TTL for same PATH, refreshes on option or PATH change, and reduces GET docker spawns', async () => {
  const binA = join(root, 'docker-bin-a');
  const binB = join(root, 'docker-bin-b');
  await mkdir(binA, { recursive: true });
  await mkdir(binB, { recursive: true });
  const logA = join(root, 'docker-calls-a.log');
  const logB = join(root, 'docker-calls-b.log');

  const writeMockDocker = async (dir: string, logPath: string, ok: boolean) => {
    const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$1" = "info" ]; then
  ${ok ? 'echo "27.0.0"; exit 0' : 'echo "Cannot connect to the Docker daemon" >&2; exit 1'}
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  ${ok ? 'exit 0' : 'exit 1'}
fi
exit 0
`;
    const file = join(dir, 'docker');
    await writeFile(file, script, 'utf8');
    await chmod(file, 0o755);
  };

  await writeMockDocker(binA, logA, true);
  await writeMockDocker(binB, logB, false);

  try {
    w.resetSandboxAvailabilityCacheForTest();
    process.env.PATH = `${binA}:${originalPath}`;

    const [r1, r2, r3] = await Promise.all([w.sandboxAvailability(), w.sandboxAvailability(), w.sandboxAvailability()]);
    assert.equal(r1.available, true);
    assert.equal(r2.available, true);
    assert.equal(r3.available, true);

    // Also hit GET /api/workspace/projects/:id twice
    const p1 = await app.inject({ method: 'GET', url: `/api/workspace/projects/${project.id}`, headers: { authorization: `Bearer ${ownerToken}` } });
    const p2 = await app.inject({ method: 'GET', url: `/api/workspace/projects/${project.id}`, headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(p1.statusCode, 200);
    assert.equal(p2.statusCode, 200);
    assert.equal(p1.json().sandbox.available, true);

    const callsA = (await readFile(logA, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsA.length, 2, `Expected single probe (info + image inspect), got: ${callsA.join('; ')}`);

    // Explicit refresh probes again
    await w.sandboxAvailability({ refresh: true });
    const callsAAfterRefresh = (await readFile(logA, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsAAfterRefresh.length, 4);

    // Changing PATH invalidates cache key immediately
    process.env.PATH = `${binB}:${originalPath}`;
    const rB = await w.sandboxAvailability();
    assert.equal(rB.available, false);
    const callsB = (await readFile(logB, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsB.length, 1);
  } finally {
    process.env.PATH = originalPath;
    w.resetSandboxAvailabilityCacheForTest();
  }
});

test('Sandbox bash preserves container on normal non-zero exit codes and kills container only on timeout/abort/transport errors', async () => {
  const mockBin = join(root, 'mock-docker-bash');
  await mkdir(mockBin, { recursive: true });
  const dockerLog = join(root, 'mock-docker-bash.log');
  await writeFile(
    join(mockBin, 'docker'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}
if [ "$1" = "kill" ]; then
  exit 0
fi
if [ "$1" = "exec" ]; then
  # args: exec --workdir /workspace <container> bash --noprofile --norc -c <cmd>
  cmd="\${@: -1}"
  case "$cmd" in
    *"EXIT_127"*)
      echo "cmd-missing" >&2
      exit 127
      ;;
    *"EXIT_125"*)
      echo "docker exec daemon error" >&2
      exit 125
      ;;
    *"EXIT_1"*)
      echo "out-one"
      echo "err-one" >&2
      exit 1
      ;;
    *"EXIT_OK"*)
      echo "still-alive"
      exit 0
      ;;
    *"DAEMON_ERR"*)
      echo "Error response from daemon: Container xyz is not running" >&2
      exit 1
      ;;
    *"SLEEP_LONG"*)
      sleep 10
      exit 0
      ;;
  esac
fi
exit 0
`,
    'utf8'
  );
  await chmod(join(mockBin, 'docker'), 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${mockBin}:${originalPath}`;
  try {
    const mapping = await d.resolveScope(project.id, scope.id);
    const sbSess = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id, mode: 'sandbox' });
    const sbTurn = s.put('workspaceTurns', {
      sessionId: sbSess.id,
      projectId: project.id,
      authorId: owner.id,
      deviceId: ownerDevice.id,
      scopeRevision: scope.revision,
      connectionId: connection.id,
      model: 'fixture',
      allowEdits: true,
      allowCommands: true,
      status: 'running'
    });
    const tools = w.workspaceTools(sbTurn, mapping, new AbortController().signal, 'mock-container-1');
    const bash = tools.find((t: any) => t.name === 'bash')!;

    // 1. Exit 1 returns { exitCode: 1, stdout, stderr } without killing container
    const res1 = await bash.execute('c1', { command: 'EXIT_1' });
    const parsed1 = JSON.parse(res1.content[0].text);
    assert.equal(parsed1.exitCode, 1);
    assert.match(parsed1.stdout, /out-one/);
    assert.match(parsed1.stderr, /err-one/);

    // 2. Exit 127 returns { exitCode: 127, ... } without killing container
    const res127 = await bash.execute('c2', { command: 'EXIT_127' });
    const parsed127 = JSON.parse(res127.content[0].text);
    assert.equal(parsed127.exitCode, 127);
    assert.match(parsed127.stderr, /cmd-missing/);

    // 3. Subsequent command succeeds in the same container, and zero `docker kill` calls occurred
    const resOk = await bash.execute('c3', { command: 'EXIT_OK' });
    const parsedOk = JSON.parse(resOk.content[0].text);
    assert.equal(parsedOk.exitCode, 0);
    assert.match(parsedOk.stdout, /still-alive/);
    let logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.some((l) => l.startsWith('kill ')), false, 'Non-zero container exit must NOT invoke docker kill');

    // 4. Exit 125 (docker transport error) kills container and rejects
    await assert.rejects(() => bash.execute('c4', { command: 'EXIT_125' }), /docker exec daemon error/);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 1);

    // 5. Daemon stderr error kills container and rejects
    await assert.rejects(() => bash.execute('c5', { command: 'DAEMON_ERR' }), /Error response from daemon/);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 2);

    // 6. Timeout kills container and rejects
    await assert.rejects(() => bash.execute('c6', { command: 'SLEEP_LONG', timeoutSeconds: 0.1 }), /timed out/i);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 3);

    // 7. AbortSignal kills container and rejects
    const ctl = new AbortController();
    const pending = bash.execute('c7', { command: 'SLEEP_LONG', timeoutSeconds: 10 }, ctl.signal);
    setTimeout(() => ctl.abort(), 50);
    await assert.rejects(() => pending, /cancelled/i);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 4);

    s.put('workspaceTurns', { id: sbTurn.id, status: 'completed' });
  } finally {
    process.env.PATH = prevPath;
  }
});

test('Lease contention waits via eventBus without spin-polling and wakes immediately on releaseLease', async () => {
  const mapping = (await d.resolveScope(project.id, scope.id))!;
  const holderTurnId = 'external-lease-holder';
  assert.equal(d.acquireLease(mapping.root, holderTurnId), true);

  let leaseEvents = 0;
  const onChange = (ev: any) => {
    if (ev?.kind === 'workspaceLeases') leaseEvents++;
  };
  s.eventBus.on('change', onChange);

  try {
    const sess = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id, mode: 'host' });
    const queued = w.startTurn(owner.id, ownerDevice.id, sess.id, {
      message: 'Wait cleanly for lease',
      connectionId: connection.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });

    // Wait 300ms while lease is held — turn stays queued and no spin-polling happens
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(s.get('workspaceTurns', queued.id)?.status, 'queued');
    assert.equal(leaseEvents, 0, 'Waiting turn must not spin-write workspaceLeases');

    // Release lease -> turn wakes immediately via eventBus and completes
    const releasedAt = Date.now();
    d.releaseLease(holderTurnId);
    const done = await waitTurn(queued.id);
    assert.equal(done.status, 'completed', done.error);
    assert.ok(Date.now() - releasedAt < 2000, 'Turn should wake promptly on releaseLease without waiting for 3s fallback');
  } finally {
    s.eventBus.off('change', onChange);
    d.releaseLease(holderTurnId);
  }
});

test('providers.ts does not run spawnSync at import time and deduplicates lazy async agy models discovery', async () => {
  const agyBin = join(root, 'fake-agy-bin');
  await mkdir(agyBin, { recursive: true });
  const agyCalls = join(root, 'agy-calls.log');
  await writeFile(
    join(agyBin, 'agy'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(agyCalls)}
sleep 0.05
echo "gemini-4-argon	Gemini 4 Argon"
echo "gemini-4-hydrogen	Gemini 4 Hydrogen"
`,
    'utf8'
  );
  await chmod(join(agyBin, 'agy'), 0o755);

  const script = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
delete process.env.AGY_PI_MODELS;
process.env.PATH = ${JSON.stringify(agyBin)} + ':' + process.env.PATH;
const providers = await import('./src/server/providers.ts');
let callsAfterImport = '';
try { callsAfterImport = readFileSync(${JSON.stringify(agyCalls)}, 'utf8'); } catch {}
assert.equal(callsAfterImport, '', 'Importing providers.ts must NOT spawn agy synchronously');
await Promise.all([
  providers.ensureAgyModelsDiscovered(),
  providers.ensureAgyModelsDiscovered(),
  providers.ensureAgyModelsDiscovered()
]);
assert.equal(process.env.AGY_PI_MODELS, 'gemini-4-argon,gemini-4-hydrogen');
await providers.ensureAgyModelsDiscovered();
const calls = readFileSync(${JSON.stringify(agyCalls)}, 'utf8').trim().split('\\n').filter(Boolean);
assert.equal(calls.length, 1, 'Concurrent and cached calls must only spawn agy models once');
`;

  const res = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, RELAY_DATA_DIR: join(root, 'child-data') },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (b) => { stderr += b.toString(); });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  assert.equal(res.code, 0, res.stderr);
});

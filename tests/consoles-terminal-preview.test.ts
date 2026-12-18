import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { initGitSourceRepo } from './helpers/git-fixture.js';

const { root: dir } = await createTempRoot('relay-consoles-term-preview-');
const origPath = process.env.PATH || '';

let consoleUpstreamPort = 0;
let deployUpstreamPort = 0;
let consoleUpstream: http.Server;
let deployUpstream: http.Server;
const upstreamLogs: Array<{ target: string; url: string; headers: http.IncomingHttpHeaders }> = [];

await new Promise<void>((resolve) => {
  consoleUpstream = http.createServer((req, res) => {
    upstreamLogs.push({ target: 'console', url: req.url || '/', headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<h1>Console App ${req.url}</h1>`);
  });
  consoleUpstream.on('upgrade', (req, socket) => {
    upstreamLogs.push({ target: 'console-ws', url: req.url || '/', headers: req.headers });
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  consoleUpstream.listen(0, '127.0.0.1', () => {
    consoleUpstreamPort = (consoleUpstream.address() as any).port;
    resolve();
  });
});

await new Promise<void>((resolve) => {
  deployUpstream = http.createServer((req, res) => {
    upstreamLogs.push({ target: 'deploy', url: req.url || '/', headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<h1>Deploy App ${req.url}</h1>`);
  });
  deployUpstream.listen(0, '127.0.0.1', () => {
    deployUpstreamPort = (deployUpstream.address() as any).port;
    resolve();
  });
});

// Shim docker binary: executes real interactive shells for `docker exec -it` (under Bun.Terminal PTY)
// and runs `reapContainerExec` scripts locally so ORCHESTRA_EXEC_ID reaping is verified end-to-end.
const binDir = join(dir, 'bin');
const dockerLog = join(dir, 'docker.log');
const ptyWorkdir = join(dir, 'pty-workspace');
const posixBinDir = join(dir, 'posix-bin');
await mkdir(binDir, { recursive: true });
await mkdir(ptyWorkdir, { recursive: true });
await mkdir(posixBinDir, { recursive: true });

const mockDocker = `#!/bin/sh
printf '%s\\n' "$*" >> '${dockerLog}'
cmd="$1"
shift
case "$cmd" in
  exec)
    if [ "$1" = "-it" ]; then
      shift
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --env) export "$2"; shift 2 ;;
          -w) shift 2 ;;
          *) break ;;
        esac
      done
      container="$1"
      shift
      cd '${ptyWorkdir}'
      exec "$@"
    fi
    container="$1"
    shift
    if [ "$container" = "posix-only-box" ]; then
      PATH='${posixBinDir}' exec "$@"
    fi
    exec "$@"
    ;;
  inspect)
    printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"HostConfig":{"Tmpfs":{}},"Pid":0,"Running":true,"Id":"cid-term","Image":"sha256:termimg"}'
    exit 0
    ;;
  port)
    printf '127.0.0.1:${consoleUpstreamPort}\\n'
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;
await writeFile(join(binDir, 'docker'), mockDocker, { mode: 0o755 });
await chmod(join(binDir, 'docker'), 0o755);
process.env.PATH = `${binDir}:${origPath}`;

const store = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const origin = await import('../src/server/preview-origin.js');
const consolesMod = await import('../src/server/consoles.js');
const { createApp } = await import('../src/server/app.js');
const { serveDeployments, deploymentLink } = await import('../src/server/deployments.js');
const { reapContainerExec } = await import('../src/server/docker.js');

let app: any;
let appPort: number;
let appOrigin: string;
let owner: any;
let ownerToken: string;
let operatorA: any;
let operatorAToken: string;
let viewerAToken: string;
let operatorBToken: string;
let projectA: any;
let projectB: any;
let repoA: any;

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

async function api(method: string, url: string, token: string, payload?: any, headers?: Record<string, string>) {
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(payload !== undefined ? { payload } : {})
  });
}

function connectWs(path: string, wsOrigin?: string) {
  const url = `ws://127.0.0.1:${appPort}${path}`;
  return new WebSocket(url, wsOrigin !== undefined ? { origin: wsOrigin } : undefined);
}

async function expectUpgradeRejected(path: string, wsOrigin?: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ws = connectWs(path, wsOrigin);
    let opened = false;
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`Timed out waiting for WS rejection on ${path}`));
    }, 3000);
    ws.on('open', () => {
      opened = true;
      clearTimeout(timer);
      ws.terminate();
      reject(new Error(`Expected WS upgrade to fail for ${path} (origin=${wsOrigin})`));
    });
    ws.on('error', () => {
      clearTimeout(timer);
      if (!opened) resolve();
    });
    ws.on('unexpected-response', () => {
      clearTimeout(timer);
      if (!opened) resolve();
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (!opened) resolve();
    });
  });
}

async function openAndCollect(path: string, wsOrigin = appOrigin) {
  const ws = connectWs(path, wsOrigin);
  const messages: Array<{ isBinary: boolean; text: string; json?: any }> = [];
  let closed: { code: number; reason: string } | null = null;
  let notify: (() => void) | null = null;
  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  ws.on('message', (data, isBinary) => {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    let json: any;
    if (!isBinary) {
      try { json = JSON.parse(text); } catch {}
    }
    messages.push({ isBinary, text, json });
    wake();
  });
  ws.on('close', (code, reasonBuf) => {
    closed = { code, reason: reasonBuf.toString('utf8') };
    wake();
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for WS condition; got=${JSON.stringify(messages)} closed=${JSON.stringify(closed)}`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          if (notify === done) notify = null;
          resolve();
        }, Math.min(remaining, 100));
        const done = () => {
          clearTimeout(t);
          resolve();
        };
        notify = done;
      });
    }
  };
  return {
    ws,
    messages,
    get closed() { return closed; },
    waitFor,
    outputText: () => messages.filter((m) => m.isBinary).map((m) => m.text).join('')
  };
}

function rawHttp(port: number, opts: { host?: string; path?: string; method?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.host ? { host: opts.host } : {}), ...opts.headers };
    const r = http.request({ host: '127.0.0.1', port, path: opts.path || '/', method: opts.method || 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
}

function wsRawHandshake(port: number, host: string, cookie: string, originHeader?: string, path = '/ws') {
  return new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () =>
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}${originHeader ? `Origin: ${originHeader}\r\n` : ''}\r\n`
      )
    );
    let data = '';
    s.setTimeout(3000, () => s.destroy(new Error('ws handshake timeout')));
    s.on('data', (c) => { data += c.toString(); });
    s.on('close', () => resolve(data));
    s.on('error', reject);
  });
}

beforeAll(async () => {
  app = await createApp();
  await app.listen({ host: '127.0.0.1', port: 0 });
  appPort = (app.server.address() as any).port;
  appOrigin = `http://127.0.0.1:${appPort}`;

  const rOwner = store.redeemInvite(store.issueInvite(undefined, 'owner').token, 'Owner');
  owner = rOwner.user;
  ownerToken = rOwner.token;

  projectA = store.put('projects', { name: 'TP Project A' });
  projectB = store.put('projects', { name: 'TP Project B' });

  const rOpA = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id]).token, 'Op A');
  operatorA = rOpA.user;
  operatorAToken = rOpA.token;

  const rViewerA = store.redeemInvite(store.issueInvite(undefined, 'viewer', [projectA.id]).token, 'Viewer A');
  viewerAToken = rViewerA.token;

  const rOpB = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectB.id]).token, 'Op B');
  operatorBToken = rOpB.token;

  const src = join(dir, 'repo-src');
  await initGitSourceRepo(src, {
    userName: 'Dev',
    userEmail: 'dev@example.com',
    files: { 'index.ts': 'console.log(1);\n' },
    commitMessage: 'init'
  });
  repoA = await git.importRepository(src, 'tp-repo', projectA.id);
  repoA = store.put('repos', { id: repoA.id, port: consoleUpstreamPort });
});

afterAll(async () => {
  process.env.PATH = origPath;
  await app.close();
  await new Promise<void>((r) => consoleUpstream.close(() => r()));
  await new Promise<void>((r) => deployUpstream.close(() => r()));
  await cleanupTempRoot(dir, store.db);
});

test('terminal WS rejects invalid origins, query secrets, bad UUIDs, cross-target/single-use tickets, and viewer deployment tickets', async () => {
  const c1 = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id })).json().console;
  const c2 = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id })).json().console;
  const dep = store.put('deployments', {
    repoId: repoA.id,
    projectId: projectA.id,
    userId: owner.id,
    status: 'running',
    port: deployUpstreamPort,
    name: 'relay-deploy-test-1'
  });
  const depStopped = store.put('deployments', {
    repoId: repoA.id,
    projectId: projectA.id,
    userId: owner.id,
    status: 'stopped',
    name: 'relay-deploy-stopped'
  });

  try {
    // Deployment & preview terminal-ticket enforce canOperate (viewer denied, operator allowed)
    assert.equal((await api('POST', `/api/deployments/${dep.id}/terminal-ticket`, viewerAToken)).statusCode, 403);
    assert.equal((await api('POST', `/api/previews/${dep.id}/terminal-ticket`, viewerAToken)).statusCode, 403);
    assert.equal((await api('POST', `/api/deployments/${dep.id}/terminal-ticket`, operatorBToken)).statusCode, 403);
    assert.equal((await api('POST', `/api/deployments/${depStopped.id}/terminal-ticket`, operatorAToken)).statusCode, 400);

    assert.equal((await api('POST', `/api/deployments/${dep.id}/terminal-ticket`, ownerToken)).statusCode, 200);
    const depTicketRes = await api('POST', `/api/deployments/${dep.id}/terminal-ticket`, operatorAToken);
    assert.equal(depTicketRes.statusCode, 200);
    assert.equal(depTicketRes.json().wsPath, `/api/deployments/${dep.id}/terminal`);

    const prevTicketRes = await api('POST', `/api/previews/${dep.id}/terminal-ticket`, operatorAToken);
    assert.equal(prevTicketRes.statusCode, 200);
    assert.equal(prevTicketRes.json().wsPath, `/api/previews/${dep.id}/terminal`);

    // Upgrade rejections (missing Origin, 'null' Origin, preview Origin, ?token=, ?ticket=, non-UUID)
    await expectUpgradeRejected(`/api/consoles/${c1.id}/terminal`, undefined);
    await expectUpgradeRejected(`/api/consoles/${c1.id}/terminal`, 'null');
    await expectUpgradeRejected(`/api/consoles/${c1.id}/terminal`, `http://${origin.consoleLabel(c1.id)}.localhost:4311`);
    await expectUpgradeRejected(`/api/consoles/${c1.id}/terminal?token=secret`, appOrigin);
    await expectUpgradeRejected(`/api/consoles/${c1.id}/terminal?ticket=secret`, appOrigin);
    await expectUpgradeRejected('/api/consoles/not-a-uuid/terminal', appOrigin);
    await expectUpgradeRejected(`/api/deployments/${dep.id}/terminal`, 'null');

    // Non-auth first frame rejected
    const badFrame = await openAndCollect(`/api/consoles/${c1.id}/terminal`);
    badFrame.ws.send(JSON.stringify({ type: 'input', data: 'whoami\n' }));
    await badFrame.waitFor(() => Boolean(badFrame.closed));
    assert.ok(badFrame.messages.some((m) => m.json?.type === 'error'));

    // Cross-target ticket rejected (ticket for c1 used on c2)
    const t1 = (await api('POST', `/api/consoles/${c1.id}/terminal-ticket`, operatorAToken)).json().ticket;
    const crossTarget = await openAndCollect(`/api/consoles/${c2.id}/terminal`);
    crossTarget.ws.send(JSON.stringify({ type: 'auth', ticket: t1 }));
    await crossTarget.waitFor(() => Boolean(crossTarget.closed));
    assert.ok(crossTarget.messages.some((m) => m.json?.type === 'error' && /does not match/i.test(m.json.message)));

    // Single-use enforcement: t1 was consumed by failed cross-target attempt, cannot be reused even on c1
    const replay = await openAndCollect(`/api/consoles/${c1.id}/terminal`);
    replay.ws.send(JSON.stringify({ type: 'auth', ticket: t1 }));
    await replay.waitFor(() => Boolean(replay.closed));
    assert.ok(replay.messages.some((m) => m.json?.type === 'error'));

    // Cross-kind ticket rejected (deployment ticket used on console WS)
    const depTok = depTicketRes.json().ticket;
    const crossKind = await openAndCollect(`/api/consoles/${c1.id}/terminal`);
    crossKind.ws.send(JSON.stringify({ type: 'auth', ticket: depTok }));
    await crossKind.waitFor(() => Boolean(crossKind.closed));
    assert.ok(crossKind.messages.some((m) => m.json?.type === 'error'));

    // Revoked device / disabled user fails ticket auth
    const tempInvite = store.issueInvite(undefined, 'operator', [projectA.id]);
    const tempUser = store.redeemInvite(tempInvite.token, 'Temp Op');
    const tempTicket = (await api('POST', `/api/consoles/${c1.id}/terminal-ticket`, tempUser.token)).json().ticket;
    const tempDevice = store.all('devices').find((d) => d.userId === tempUser.user.id)!;
    store.del('devices', tempDevice.id);
    const revokedDevConn = await openAndCollect(`/api/consoles/${c1.id}/terminal`);
    revokedDevConn.ws.send(JSON.stringify({ type: 'auth', ticket: tempTicket }));
    await revokedDevConn.waitFor(() => Boolean(revokedDevConn.closed));
    assert.ok(revokedDevConn.messages.some((m) => m.json?.type === 'error' && /revoked/i.test(m.json.message)));
    store.del('users', tempUser.user.id);
  } finally {
    await consolesMod.removeConsole(c1.id);
    await consolesMod.removeConsole(c2.id);
    store.del('deployments', dep.id);
    store.del('deployments', depStopped.id);
  }
});

test('terminal WS runs real Bun.Terminal PTY (ready ordering, echo, resize, Ctrl-C, ping, exit code, ORCHESTRA_EXEC_ID reap, live revocation, and deployment/preview terminals)', async () => {
  const c = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id })).json().console;
  const dep = store.put('deployments', {
    repoId: repoA.id,
    projectId: projectA.id,
    userId: owner.id,
    status: 'running',
    port: deployUpstreamPort,
    name: 'relay-deploy-pty'
  });

  try {
    // 1. Console PTY: ready, echo (JSON + binary), resize, Ctrl-C, ping, exit 42
    const ticket1 = (await api('POST', `/api/consoles/${c.id}/terminal-ticket`, operatorAToken)).json().ticket;
    const conn = await openAndCollect(`/api/consoles/${c.id}/terminal`);
    conn.ws.send(JSON.stringify({ type: 'auth', ticket: ticket1, cols: 88, rows: 26 }));
    await conn.waitFor(() => conn.messages.some((m) => m.json?.type === 'ready'));
    assert.equal(conn.messages[0].isBinary, false);
    assert.deepEqual(conn.messages[0].json, { type: 'ready', cols: 88, rows: 26 });

    // Resize and verify stty size + binary input + JSON input
    conn.ws.send(JSON.stringify({ type: 'resize', cols: 105, rows: 35 }));
    conn.ws.send(JSON.stringify({ type: 'input', data: 'stty size; echo ECHO_JSON_OK\n' }));
    await conn.waitFor(() => conn.outputText().includes('35 105') && conn.outputText().includes('ECHO_JSON_OK'));

    conn.ws.send(Buffer.from('echo ECHO_BIN_OK\n', 'utf8'), { binary: true });
    await conn.waitFor(() => conn.outputText().includes('ECHO_BIN_OK'));

    // Ctrl-C interrupts sleep 30 and returns shell control
    conn.ws.send(JSON.stringify({ type: 'input', data: 'sleep 30\n' }));
    await new Promise((r) => setTimeout(r, 150));
    conn.ws.send(JSON.stringify({ type: 'input', data: '\x03' }));
    conn.ws.send(JSON.stringify({ type: 'input', data: 'echo AFTER_SIGINT\n' }));
    await conn.waitFor(() => conn.outputText().includes('AFTER_SIGINT'));

    // Ping updates lastUsed without sending extra text frames
    const msgCountBeforePing = conn.messages.filter((m) => !m.isBinary).length;
    conn.ws.send(JSON.stringify({ type: 'ping' }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(conn.messages.filter((m) => !m.isBinary).length, msgCountBeforePing);

    // Exit 42 reports exact code from proc.exited
    conn.ws.send(JSON.stringify({ type: 'input', data: 'exit 42\n' }));
    await conn.waitFor(() => Boolean(conn.closed));
    const exitFrame = conn.messages.find((m) => !m.isBinary && m.json?.type === 'exit');
    assert.deepEqual(exitFrame?.json, { type: 'exit', code: 42 });

    // 2. Disconnect reaps ORCHESTRA_EXEC_ID background child processes inside container
    const ticket2 = (await api('POST', `/api/consoles/${c.id}/terminal-ticket`, operatorAToken)).json().ticket;
    const conn2 = await openAndCollect(`/api/consoles/${c.id}/terminal`);
    conn2.ws.send(JSON.stringify({ type: 'auth', ticket: ticket2, cols: 80, rows: 24 }));
    await conn2.waitFor(() => conn2.messages.some((m) => m.json?.type === 'ready'));
    conn2.ws.send(JSON.stringify({ type: 'input', data: 'sleep 45 & echo BG_PID=$!\n' }));
    await conn2.waitFor(() => /BG_PID=\d+/.test(conn2.outputText()));
    const bgPid = Number(conn2.outputText().match(/BG_PID=(\d+)/)![1]);
    assert.ok(bgPid > 0);
    conn2.ws.close();
    await conn2.waitFor(() => Boolean(conn2.closed));
    // Give reapContainerExec a brief moment to complete
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(bgPid, 0); } catch { alive = false; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(alive, false, 'disconnect must reap ORCHESTRA_EXEC_ID child process');

    // 3. Deployment & Preview terminal WS bypass ingress block and work identically; live demotion closes WS
    await withEnv({ RELAY_ALLOW_SAME_ORIGIN_PREVIEW: undefined, ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW: undefined }, async () => {
      const depTicket = (await api('POST', `/api/deployments/${dep.id}/terminal-ticket`, operatorAToken)).json().ticket;
      const depWs = await openAndCollect(`/api/deployments/${dep.id}/terminal`);
      depWs.ws.send(JSON.stringify({ type: 'auth', ticket: depTicket }));
      await depWs.waitFor(() => depWs.messages.some((m) => m.json?.type === 'ready'));
      depWs.ws.send(JSON.stringify({ type: 'input', data: 'echo DEPLOY_PTY_OK\n' }));
      await depWs.waitFor(() => depWs.outputText().includes('DEPLOY_PTY_OK'));

      // Demoting operatorA to viewer immediately closes live terminal
      store.put('users', { id: operatorA.id, role: 'viewer' });
      await depWs.waitFor(() => Boolean(depWs.closed));
      assert.equal(depWs.closed?.code, 4003);
      store.put('users', { id: operatorA.id, role: 'operator' });

      // /api/previews/:id/terminal also works
      const prevTicket = (await api('POST', `/api/previews/${dep.id}/terminal-ticket`, operatorAToken)).json().ticket;
      const prevWs = await openAndCollect(`/api/previews/${dep.id}/terminal`);
      prevWs.ws.send(JSON.stringify({ type: 'auth', ticket: prevTicket }));
      await prevWs.waitFor(() => prevWs.messages.some((m) => m.json?.type === 'ready'));
      prevWs.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\n' }));
      await prevWs.waitFor(() => Boolean(prevWs.closed));
      assert.equal(prevWs.messages.find((m) => m.json?.type === 'exit')?.json?.code, 0);
    });
  } finally {
    store.put('users', { id: operatorA.id, role: 'operator' });
    await consolesMod.removeConsole(c.id);
    store.del('deployments', dep.id);
  }
});

test('console previews use isolated c-<hex> hosts and enforce cross-kind isolation', async () => {
  const c = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id })).json().console;
  const dep = store.put('deployments', {
    repoId: repoA.id,
    projectId: projectA.id,
    userId: owner.id,
    status: 'running',
    port: deployUpstreamPort,
    name: 'relay-deploy-preview-isolation'
  });

  // 1. preview-origin helpers
  const cLabel = origin.consoleLabel(c.id);
  assert.match(cLabel, /^c-[0-9a-f]{32}$/);
  assert.equal(origin.consoleIdFromLabel(cLabel), c.id);
  const testCfg: any = { mode: 'origin', scheme: 'http', hostname: 'localhost', port: 4311, suffix: 'localhost:4311', baseOrigin: 'http://localhost:4311', secure: false };
  const resolvedCon = origin.resolvePreviewHost(`${cLabel}.localhost:4311`, testCfg) as any;
  assert.deepEqual([resolvedCon.kind, resolvedCon.id], ['console', c.id]);

  const previewServer = await withEnv({ RELAY_PREVIEW_PORT: '0' }, async () => {
    const s = serveDeployments('127.0.0.1');
    await new Promise<void>((r) => s.once('listening', () => r()));
    return s;
  });

  try {
    const pPort = (previewServer.address() as any).port;
    const hostC = `${cLabel}.localhost:${pPort}`;
    const hostD = `${origin.deploymentLabel(dep.id)}.localhost:${pPort}`;
    const originC = `http://${hostC}`;
    const originD = `http://${hostD}`;

    // 2. Isolated Per-Origin Mode
    await withEnv({ RELAY_BASE_URL: appOrigin, RELAY_PREVIEW_BASE_URL: `http://localhost:${pPort}` }, async () => {
      assert.equal((await api('POST', `/api/consoles/${c.id}/preview-link`, viewerAToken)).statusCode, 403);
      const linkRes = await api('POST', `/api/consoles/${c.id}/preview-link`, operatorAToken);
      assert.equal(linkRes.statusCode, 200, linkRes.body);
      const conUrl = linkRes.json().url;
      assert.ok(conUrl.startsWith(`${originC}/__orchestra/open#`), conUrl);
      const conTok = conUrl.split('#')[1];

      const depLinkUrl = deploymentLink(dep, owner.id);
      const depTok = depLinkUrl.split('#')[1];

      // Deployment grant cannot claim console host and console grant cannot claim deployment host
      assert.equal((await rawHttp(pPort, { host: hostC, path: '/__orchestra/claim', method: 'POST', body: depTok, headers: { origin: originC } })).status, 401);
      assert.equal((await rawHttp(pPort, { host: hostD, path: '/__orchestra/claim', method: 'POST', body: conTok, headers: { origin: originD } })).status, 401);

      // Open + Claim console grant
      const openPage = await rawHttp(pPort, { host: hostC, path: '/__orchestra/open' });
      assert.equal(openPage.status, 200);
      assert.ok(openPage.body.includes('Opening console'));

      const claimC = await rawHttp(pPort, { host: hostC, path: '/__orchestra/claim', method: 'POST', body: conTok, headers: { origin: originC, 'sec-fetch-site': 'same-origin' } });
      assert.equal(claimC.status, 200);
      const cookieC = (([] as string[]).concat(claimC.headers['set-cookie'] || [])[0] || '').split(';')[0];
      assert.ok(cookieC.startsWith(`orch_pv2_${cLabel}=`));

      const proxiedC = await rawHttp(pPort, { host: hostC, path: '/hello', headers: { cookie: cookieC } });
      assert.equal(proxiedC.status, 200);
      assert.equal(proxiedC.body, '<h1>Console App /hello</h1>');

      // WebSocket proxy on console isolated origin
      assert.match(await wsRawHandshake(pPort, hostC, cookieC, originC, '/hmr'), /101 Switching Protocols/);

      // Console cookie cannot unlock deployment host
      assert.equal((await rawHttp(pPort, { host: hostD, path: '/', headers: { cookie: cookieC } })).status, 401);

      // Demoting operatorA to viewer revokes console preview access immediately
      store.put('users', { id: operatorA.id, role: 'viewer' });
      assert.equal((await rawHttp(pPort, { host: hostC, path: '/', headers: { cookie: cookieC } })).status, 401);
      store.put('users', { id: operatorA.id, role: 'operator' });
      assert.equal((await rawHttp(pPort, { host: hostC, path: '/', headers: { cookie: cookieC } })).status, 200);
    });

  } finally {
    store.put('users', { id: operatorA.id, role: 'operator' });
    await new Promise<void>((r) => previewServer.close(() => r()));
    await consolesMod.removeConsole(c.id);
    store.del('deployments', dep.id);
  }
});

test('reapContainerExec falls back to POSIX sh when bash is absent in container', async () => {
  const { symlinkSync } = await import('node:fs');
  for (const [name, candidates] of [
    ['sh', ['/bin/dash', '/bin/sh', '/usr/bin/dash', '/usr/bin/sh']],
    ['tr', ['/usr/bin/tr', '/bin/tr']],
    ['grep', ['/usr/bin/grep', '/bin/grep']],
    ['kill', ['/bin/kill', '/usr/bin/kill']]
  ] as Array<[string, string[]]>) {
    const dest = join(posixBinDir, name);
    if (!existsSync(dest)) {
      const src = candidates.find((p) => existsSync(p));
      if (src) symlinkSync(src, dest);
    }
  }
  const child = Bun.spawn(['/bin/sh', '-c', 'sleep 30'], {
    env: { ...process.env, ORCHESTRA_EXEC_ID: 'posix-exec-99' }
  });
  await reapContainerExec('posix-only-box', 'posix-exec-99');
  const code = await child.exited;
  assert.notEqual(code, 0);
});

test('named console previews support auto-derivation, uniqueness, canonical named origin enforcement, and grant invalidation on PATCH', async () => {
  const createdConsoleIds: string[] = [];
  let depTakenId: string | undefined;
  let previewServer: ReturnType<typeof serveDeployments> | undefined;

  try {
    const c1Res = await api('POST', '/api/consoles', operatorAToken, {
      repoId: repoA.id,
      customName: 'Debug Box',
      previewSubdomain: 'dev-shell'
    });
    assert.equal(c1Res.statusCode, 200, c1Res.body);
    const c1 = c1Res.json().console;
    createdConsoleIds.push(c1.id);
    assert.equal(c1.previewSubdomain, 'dev-shell');

    const cAuto1Res = await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, customName: 'Debug Box' });
    assert.equal(cAuto1Res.statusCode, 200, cAuto1Res.body);
    const cAuto1 = cAuto1Res.json().console;
    createdConsoleIds.push(cAuto1.id);
    assert.equal(cAuto1.previewSubdomain, 'debug-box');

    const cAutoDupRes = await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, customName: 'Debug Box' });
    assert.equal(cAutoDupRes.statusCode, 200, cAutoDupRes.body);
    const cAutoDup = cAutoDupRes.json().console;
    createdConsoleIds.push(cAutoDup.id);
    assert.equal(cAutoDup.previewSubdomain, null);

    const cDisabledRes = await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, customName: 'Explicit Off', previewSubdomain: '' });
    assert.equal(cDisabledRes.statusCode, 200, cDisabledRes.body);
    const cDisabled = cDisabledRes.json().console;
    createdConsoleIds.push(cDisabled.id);
    assert.equal(cDisabled.previewSubdomain, null);

    // Explicit conflict against existing console or deployment returns 409; invalid whitespace/reserved returns 400
    const depTaken = store.put('deployments', { repoId: repoA.id, projectId: projectA.id, userId: owner.id, status: 'stopped', previewSubdomain: 'taken-by-dep' });
    depTakenId = depTaken.id;
    assert.equal((await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, previewSubdomain: 'dev-shell' })).statusCode, 409);
    assert.equal((await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, previewSubdomain: 'taken-by-dep' })).statusCode, 409);
    assert.equal((await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, previewSubdomain: '   ' })).statusCode, 400);
    assert.equal((await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, previewSubdomain: `c-${'a'.repeat(32)}` })).statusCode, 400);

    previewServer = await withEnv({ RELAY_PREVIEW_PORT: '0' }, async () => {
      const s = serveDeployments('127.0.0.1');
      await new Promise<void>((r) => s.once('listening', () => r()));
      return s;
    });
    const pPort = (previewServer.address() as any).port;
    await withEnv({ ORCHESTRA_BASE_URL: appOrigin, ORCHESTRA_PREVIEW_BASE_URL: `http://localhost:${pPort}` }, async () => {
      const namedHost = `dev-shell.localhost:${pPort}`;
      const namedOrigin = `http://${namedHost}`;
      const uuidHost = `${origin.consoleLabel(c1.id)}.localhost:${pPort}`;

      const linkRes = await api('POST', `/api/consoles/${c1.id}/preview-link`, operatorAToken);
      assert.equal(linkRes.statusCode, 200, linkRes.body);
      const linkUrl = new URL(linkRes.json().url);
      assert.equal(linkUrl.origin, namedOrigin);

      // Canonical origin enforcement: UUID host rejects with 421
      assert.equal((await rawHttp(pPort, { host: uuidHost, path: '/' })).status, 421);
      assert.equal((await rawHttp(pPort, { host: uuidHost, path: '/__orchestra/open' })).status, 421);

      const claim = await rawHttp(pPort, { host: namedHost, path: '/__orchestra/claim', method: 'POST', body: linkUrl.hash.slice(1), headers: { origin: namedOrigin } });
      assert.equal(claim.status, 200);
      const cookie = (([] as string[]).concat(claim.headers['set-cookie'] || [])[0] || '').split(';')[0];
      assert.ok(cookie.startsWith('orch_pv2_dev-shell='));
      assert.equal((await rawHttp(pPort, { host: namedHost, path: '/named', headers: { cookie } })).status, 200);
      assert.match(await wsRawHandshake(pPort, namedHost, cookie, namedOrigin, '/hmr'), /101 Switching Protocols/);

      // PATCH customName only keeps previewSubdomain and existing grants valid
      const patchCustomOnly = await api('PATCH', `/api/consoles/${c1.id}`, operatorAToken, { customName: 'Updated Label' });
      assert.equal(patchCustomOnly.statusCode, 200);
      assert.equal(patchCustomOnly.json().previewSubdomain, 'dev-shell');
      assert.equal((await rawHttp(pPort, { host: namedHost, path: '/still-ok', headers: { cookie } })).status, 200);

      // PATCH changing previewSubdomain to conflict returns 409 without disturbing existing grants
      assert.equal((await api('PATCH', `/api/consoles/${c1.id}`, operatorAToken, { previewSubdomain: 'taken-by-dep' })).statusCode, 409);
      assert.equal((await rawHttp(pPort, { host: namedHost, path: '/still-ok-2', headers: { cookie } })).status, 200);

      // PATCH renaming previewSubdomain deletes grants immediately and old host returns 421
      const renameRes = await api('PATCH', `/api/consoles/${c1.id}`, operatorAToken, { previewSubdomain: 'dev-shell-v2' });
      assert.equal(renameRes.statusCode, 200);
      assert.equal(renameRes.json().previewSubdomain, 'dev-shell-v2');
      assert.equal(store.all('previewGrants').filter((g) => g.consoleId === c1.id).length, 0);
      assert.equal((await rawHttp(pPort, { host: namedHost, path: '/', headers: { cookie } })).status, 421);

      const renamedLink = new URL((await api('POST', `/api/consoles/${c1.id}/preview-link`, operatorAToken)).json().url);
      assert.equal(renamedLink.origin, `http://dev-shell-v2.localhost:${pPort}`);
      const renamedClaim = await rawHttp(pPort, { host: renamedLink.host, path: '/__orchestra/claim', method: 'POST', body: renamedLink.hash.slice(1), headers: { origin: renamedLink.origin } });
      assert.equal(renamedClaim.status, 200);

      // PATCH clearing previewSubdomain deletes grants and restores canonical c-<uuid> host
      const clearRes = await api('PATCH', `/api/consoles/${c1.id}`, operatorAToken, { previewSubdomain: null });
      assert.equal(clearRes.statusCode, 200);
      assert.equal(clearRes.json().previewSubdomain, null);
      assert.equal(store.all('previewGrants').filter((g) => g.consoleId === c1.id).length, 0);
      assert.equal((await rawHttp(pPort, { host: renamedLink.host, path: '/' })).status, 421);

      const uuidLink = new URL((await api('POST', `/api/consoles/${c1.id}/preview-link`, operatorAToken)).json().url);
      assert.equal(uuidLink.host, uuidHost);
      const uuidClaim = await rawHttp(pPort, { host: uuidHost, path: '/__orchestra/claim', method: 'POST', body: uuidLink.hash.slice(1), headers: { origin: uuidLink.origin } });
      assert.equal(uuidClaim.status, 200);
    });
  } finally {
    if (previewServer) await new Promise<void>((r) => previewServer!.close(() => r()));
    for (const id of createdConsoleIds) await consolesMod.removeConsole(id).catch(() => {});
    if (depTakenId) store.del('deployments', depTakenId);
  }
});

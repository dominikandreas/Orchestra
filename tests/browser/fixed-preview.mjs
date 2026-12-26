#!/usr/bin/env bun
// Local HTTPS fixture. Chromium uses a fresh profile and trusts only the SPKI
// generated for the two local fixture hosts. No external DNS or infrastructure.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

if (process.env.ORCHESTRA_FIXED_TEST_CHILD !== '1') {
  const chrome = process.env.CHROME_BIN || ['chromium', 'google-chrome', 'chromium-browser']
    .find(bin => spawnSync(bin, ['--version']).status === 0);
  assert.ok(chrome, 'Chromium required; set CHROME_BIN');
  mkdirSync('node_modules/.cache', { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), 'node_modules/.cache/fixed-preview-'));
  try {
    const child = spawnSync(process.execPath, [import.meta.path], { stdio: 'inherit', timeout: 90000, env: {
      ...process.env, ORCHESTRA_FIXED_TEST_CHILD: '1', CHROME_BIN: chrome, NODE_ENV: 'test',
      ORCHESTRA_DATA_DIR: dir, RELAY_DATA_DIR: dir
    } });
    process.exitCode = child.status ?? 1;
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
} else {
  await run();
}

async function run() {
  const dir = process.env.ORCHESTRA_DATA_DIR;
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=preview.test',
    '-addext', 'subjectAltName=DNS:preview.test,DNS:dashboard.test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const pub = execFileSync('openssl', ['x509', '-in', cert, '-pubkey', '-noout']);
  const spki = createHash('sha256').update(execFileSync('openssl', ['pkey', '-pubin', '-outform', 'DER'], { input: pub })).digest('base64');
  process.env.ORCHESTRA_TLS_CERT = cert;
  process.env.ORCHESTRA_TLS_KEY = key;
  process.env.ORCHESTRA_PREVIEW_PORT = '0';
  const store = await import('../../src/server/store.ts');
  const { createApp } = await import('../../src/server/app.ts');
  const { serveDeployments } = await import('../../src/server/deployments.ts');
  const resources = [];
  const requests = [];
  let peerPath, protectedGrant, chrome;

  // Model the Docker Engine Unix API; actually run the production Bun relay.
  const routes = new Map();
  const attempts = [];
  const execs = new Map();
  const held = new Map();
  const addContainer = (id, port) => routes.set(id, port);
  const socketPath = join(dir, 'engine.sock');
  process.env.DOCKER_HOST = 'unix://' + socketPath;
  delete process.env.DOCKER_CONTEXT;
  const engine = http.createServer(async (req, res) => {
    const [, type, id, action] = req.url.split('/').slice(1);
    const send = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (type === 'containers' && !routes.has(id)) return send(404, { message: 'No such container: ' + id });
    if (type === 'containers' && action === 'json') return send(200, { Id: id });
    if (type === 'containers' && action === 'exec') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const spec = JSON.parse(body);
      assert.equal(spec.WorkingDir, '/');
      assert.deepEqual(spec.Cmd.slice(0, 3), ['bun', '--no-env-file', '-e']);
      assert.equal(spec.Cmd[4], '5173');
      const execId = createHash('sha256').update(randomUUID()).digest('hex');
      attempts.push(id);
      execs.set(execId, { id, cmd: spec.Cmd, code: null, child: null });
      return send(201, { Id: execId });
    }
    const exec = execs.get(id);
    if (type === 'exec' && action === 'json' && exec && routes.has(exec.id)) {
      return send(200, { ID: id, ContainerID: exec.id,
        ExitCode: exec.attachFailed ? 126 : exec.code, Running: !exec.attachFailed && !!exec.child && exec.code === null });
    }
    return send(404, { message: 'No such exec' });
  });
  engine.on('upgrade', (req, socket) => {
    const id = /^\/v1\.44\/exec\/([a-f0-9]{64})\/start$/.exec(req.url)?.[1];
    const exec = execs.get(id);
    assert.ok(exec && routes.has(exec.id) && !exec.child);
    assert.equal(req.headers.upgrade, 'tcp');
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    const args = exec.cmd.slice(1);
    args[3] = String(routes.get(exec.id));
    // Model a workload that delays its in-container deadline independently
    // of the daemon's attach connection and the server's HTTP deadline.
    if (args[5] === '/hold?short') args[6] = String(Date.now() + 30_000);
    const child = exec.child = Bun.spawn([process.execPath, ...args], { stdout: 'pipe', stderr: 'ignore' });
    void child.exited.then(code => { exec.code = code; });
    void (async () => {
      try {
        for await (const bytes of child.stdout) {
          if (socket.destroyed) {
            // A write after early detach can leave a synthetic 126 even after
            // the child exits. Do not silently discard writes in this fixture.
            exec.attachFailed = true;
            continue;
          }
          const frame = Buffer.alloc(8);
          frame[0] = 1;
          frame.writeUInt32BE(bytes.length, 4);
          socket.write(Buffer.concat([frame, bytes]));
        }
        socket.end();
      } catch { socket.destroy(); }
    })();
    socket.once('close', () => { exec.attachClosed = true; });
    socket.on('error', () => socket.destroy());
  });
  resources.push(engine);
  engine.listen(socketPath);
  await once(engine, 'listening');

  function upstream(name, port = 0) {
    const s = http.createServer((req, res) => {
      requests.push({ name, path: req.url, headers: req.headers });
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'workloadCookie=1; Path=/',
          'service-worker-allowed': '/', 'refresh': '0; url=/oops', 'access-control-allow-origin': '*',
          'content-security-policy': 'default-src *', 'www-authenticate': 'Basic realm="upstream"' });
        res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="assets/ui.css"><canvas width="50" height="50" tabindex="0"></canvas><script type="module" src="assets/app.js"></script>');
      } else if (req.url === '/assets/ui.css') {
        res.writeHead(200, { 'content-type': 'text/css' }); res.end('canvas { background-color: rgb(1, 2, 3); background-image: url(pixel.svg); }');
      } else if (req.url === '/assets/pixel.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      } else if (req.url === '/assets/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(name === 'B' ? `fetch(new URL('../data', import.meta.url)).catch(() => {});` : `
const peer = ${JSON.stringify(peerPath)};
const grant = ${JSON.stringify(protectedGrant)};
const base = new URL('../', import.meta.url);
const report = (stage, data) => fetch(new URL('result?stage=' + stage + '&data=' + encodeURIComponent(JSON.stringify(data)), base));
const blocked = async (fn) => { try { await fn(); return false; } catch { return true; } };
const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d');
const { paint } = await import('./lazy.js');
const own = await fetch(new URL('data', base)).then(r => r.json());
document.addEventListener('securitypolicyviolation', e => {
  report('csp', e.effectiveDirective).catch(() => {});
});
await report('load', { origin: self.origin, referrer: document.referrer, own,
  css: getComputedStyle(canvas).backgroundColor,
  parent: await blocked(() => parent.document.body),
  storage: await blocked(() => localStorage.getItem('peer')),
  cookie: await blocked(() => document.cookie),
  sw: await blocked(() => navigator.serviceWorker.register(new URL('assets/app.js', base))),
  peerFetch: await blocked(() => fetch(peer + 'data')),
  peerImport: await blocked(() => import(peer + 'assets/lazy.js')),
  control: await blocked(() => fetch('/__orchestra/fixed/claim', {method:'POST', body:grant})),
  dashboard: await blocked(() => fetch(${JSON.stringify(process.env.ORCHESTRA_BASE_URL + '/api/me')})),
  post: await blocked(() => fetch(new URL('data', base), {method:'POST'}))
});
canvas.addEventListener('pointerdown', () => { canvas.focus(); paint(ctx); report('pointer', [...ctx.getImageData(0,0,1,1).data]); });
canvas.addEventListener('keydown', e => { report('key', e.key); });
canvas.addEventListener('dblclick', async () => { await report('navigation', true); location.href = peer; });
`);
      } else if (req.url === '/assets/lazy.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' }); res.end("export function paint(ctx) {ctx.fillStyle = '#ff0000'; ctx.fillRect(0,0,1,1);}");
      } else if (req.url === '/data' || req.url?.startsWith('/result?')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ deployment: name }));
      } else if (req.url?.startsWith('/hold?')) {
        held.set(req.url, res);
        res.once('close', () => held.delete(req.url));
        res.writeHead(req.url === '/hold?rejected' ? 404 : 200, { 'content-type': 'text/plain' });
        res.write('ready\n');
      } else if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('tick\n');
        const timer = setInterval(() => res.write('tick\n'), 40);
        res.once('close', () => clearInterval(timer));
      } else if (req.url === '/redirect') {
        res.writeHead(302, { 'location': peerPath ?? '/blocked' }); res.end();
      } else {
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script>throw Error("not an asset")</script>');
      }
    });
    s.on('upgrade', (_req, socket) => { requests.push({ name, path: 'UPGRADE' }); socket.destroy(); });
    resources.push(s);
    s.listen(port, '127.0.0.1');
    return once(s, 'listening').then(() => s);
  }

  try {
    const app = await createApp();
    resources.push(app.server);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const dash = `https://dashboard.test:${app.server.address().port}`;
    process.env.ORCHESTRA_BASE_URL = dash;
    const preview = serveDeployments('127.0.0.1');
    resources.push(preview);
    await once(preview, 'listening');
    const origin = `https://preview.test:${preview.address().port}`;
    const host = new URL(origin).host;
    const owner = store.redeemInvite(store.issueInvite(undefined, 'owner').token, 'Owner');
    const viewer = store.redeemInvite(store.issueInvite(undefined, 'viewer').token, 'No access');
    const project = store.put('projects', { name: 'Fixed preview fixture' });
    async function deploy(name, containerId, projectId = project.id) {
      const server = await upstream(name);
      const port = server.address().port;
      addContainer(containerId, port);
      const row = store.put('deployments', { status: 'running', projectId, port, previewInstance: randomUUID(), containerId, containerPort: 5173 });
      return { server, row };
    }
    const { row: da } = await deploy('A', 'a'.repeat(64));
    // Even an opted-in deployment must not exchange credentials on a shared fixed host.
    store.put('deployments', { id: da.id, publicAccess: true });
    const { row: db } = await deploy('B', 'b'.repeat(64));
    const retired = await deploy('retired', 'c'.repeat(64));
    const legacy = store.put('deployments', { status: 'running', projectId: project.id, port: da.port });
    const ownerHeaders = { authorization: `Bearer ${owner.token}`, host: new URL(dash).host };
    const settings = (originValue, headers = ownerHeaders, mode = 'fixed') => app.inject({ method: 'PUT',
      url: '/api/settings/deployment-previews', headers, payload: { mode, baseOrigin: originValue } });
    const issue = async (id, headers = ownerHeaders) => app.inject({ method: 'POST', url: `/api/deployments/${id}/link`, headers });
    const viewerHeaders = { ...ownerHeaders, authorization: `Bearer ${viewer.token}` };
    assert.equal((await settings(origin, viewerHeaders)).statusCode, 403);
    assert.equal((await settings(dash.replace(/:\d+$/, ':1234'))).statusCode, 400);
    assert.equal((await settings(origin, { ...ownerHeaders, host })).statusCode, 400);
    assert.equal((await settings(origin.replace('https', 'http'))).statusCode, 400);
    assert.equal((await settings(origin)).json().effective.mode, 'fixed');
    const consoleFixture = store.put("consoles", { status: "running", userId: owner.user.id, projectId: project.id, port: da.port, name: "fixture-console" });
    const consoleApi = (action) => app.inject({ method: "POST", url: `/api/consoles/${consoleFixture.id}/${action}`, headers: ownerHeaders });
    const consoleLink = await consoleApi("preview-link");
    assert.equal(consoleLink.statusCode, 400);
    assert.match(consoleLink.body, /Console web previews are not supported/);
    assert.equal((await consoleApi("terminal-ticket")).json().wsPath, `/api/consoles/${consoleFixture.id}/terminal`);
    assert.equal((await issue(da.id, { host: ownerHeaders.host })).statusCode, 401);
    assert.equal((await issue(da.id, viewerHeaders)).statusCode, 403);
    assert.equal((await issue(da.id, { ...ownerHeaders, host })).statusCode, 400);

    const wire = (path, method, headers = {}, body) => new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: preview.address().port, rejectUnauthorized: true,
        ca: readFileSync(cert), servername: 'preview.test', path, method, headers: { Host: host, ...headers } }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', data => { text += data; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject).end(body);
    });
    const claimHeaders = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty', 'Content-Type': 'text/plain;charset=UTF-8' };
    const cors = { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' };
    const nav = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' };
    const secret = url => new URL(url).hash.slice(1);
    const fresh = async id => secret((await issue(id)).json().url);
    const exchange = (raw, headers = claimHeaders) => wire('/__orchestra/fixed/claim', 'POST', headers, raw);
    const grantId = raw => `fixed-${store.hash(raw)}`;
    assert.equal((await issue(legacy.id)).statusCode, 403, 'unmarked deployment cannot mint a fixed-host grant');
    store.put('deployments', { id: legacy.id, previewInstance: randomUUID() });
    assert.equal((await issue(legacy.id)).statusCode, 403, 'a marker without an immutable container ID is insufficient');
    const retiredMember = store.redeemInvite(store.issueInvite(undefined, 'viewer', [project.id]).token, 'Retired fixture member');
    const retiredMemberHeaders = { ...ownerHeaders, authorization: `Bearer ${retiredMember.token}` };
    const retiredLink = await issue(retired.row.id, retiredMemberHeaders);
    assert.equal(retiredLink.statusCode, 200);
    const retiredCap = (await exchange(secret(retiredLink.json().url))).text;
    assert.deepEqual(JSON.parse((await wire(retiredCap + 'data', 'GET', cors)).text), { deployment: 'retired' });
    await new Promise(resolve => retired.server.close(resolve));
    routes.delete(retired.row.containerId);
    const replacement = await upstream('replacement', retired.row.port);
    const replacementId = 'd'.repeat(64);
    addContainer(replacementId, replacement.address().port);
    const peerProject = store.put('projects', { name: 'Port reuse fixture peer' });
    const peer = store.put('deployments', { status: 'running', projectId: peerProject.id, port: retired.row.port,
      previewInstance: randomUUID(), containerId: replacementId, containerPort: 5173 });
    assert.equal((await issue(peer.id, retiredMemberHeaders)).statusCode, 403);
    assert.equal(store.get('deployments', retired.row.id).status, 'running', 'deployment row is deliberately stale');
    assert.equal((await wire(retiredCap + 'data', 'GET', cors)).status, 502);
    assert.ok(!requests.some(r => r.name === 'replacement'), 'old capability never reaches the new owner of the published port');
    const replacementCap = (await exchange(await fresh(peer.id))).text;
    assert.deepEqual(JSON.parse((await wire(replacementCap + 'data', 'GET', cors)).text), { deployment: 'replacement' });

    const grant = await fresh(da.id);
    assert.equal((await exchange(grant, { ...claimHeaders, Host: 'wrong.test', 'X-Forwarded-Host': host })).status, 421);
    assert.equal((await exchange(grant, {})).status, 403);
    const badOrigin = await exchange(grant, { ...claimHeaders, Origin: 'null' });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);
    const concurrent = await Promise.all([exchange(grant), exchange(grant)]);
    assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 401]);
    const aCapability = concurrent.find(r => r.status === 200).text;
    const asset = await wire(aCapability + 'data', 'GET', { ...cors, Cookie: 'dashboard=secret', Authorization: 'Bearer dashboard-secret',
      Referer: `${origin}${aCapability}`, 'X-Forwarded-Host': 'dashboard.test', 'X-Forwarded-For': '10.0.0.1' });
    assert.deepEqual(JSON.parse(asset.text), { deployment: 'A' });
    const head = await wire(aCapability + 'data', 'HEAD', cors);
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(asset.headers['access-control-allow-origin'], 'null');
    assert.equal(asset.headers['access-control-allow-credentials'], undefined);
    assert.equal(requests.at(-1).path, '/data');
    for (const header of ['authorization', 'cookie', 'referer', 'x-forwarded-host', 'x-forwarded-for', 'origin']) {
      assert.equal(requests.at(-1).headers[header], undefined, `upstream ${header} stripped`);
    }
    const html = await wire(aCapability, 'GET', nav);
    assert.equal(html.status, 200);
    assert.match(html.headers['content-security-policy'], /sandbox allow-scripts;/);
    for (const header of ['set-cookie', 'refresh', 'www-authenticate', 'service-worker-allowed', 'access-control-allow-origin', 'location']) {
      assert.equal(html.headers[header], undefined, `${header} stripped`);
    }
    assert.equal((await wire(aCapability, 'GET', { ...nav, 'Sec-Fetch-Dest': 'document' })).status, 403);
    assert.equal((await wire(aCapability + 'data', 'GET', { ...cors, Origin: origin })).status, 403);
    assert.equal((await wire(aCapability + 'data', 'GET', { ...cors, 'Service-Worker': 'script' })).status, 403);
    assert.equal((await wire(aCapability + 'redirect', 'GET', cors)).status, 502);
    assert.equal((await wire(aCapability + 'html', 'GET', cors)).status, 502);
    assert.equal((await wire(aCapability + '../data', 'GET', cors)).status, 404);
    assert.equal((await wire(aCapability + '%2e%2e/data', 'GET', cors)).status, 404);
    assert.equal((await wire(aCapability + 'data', 'POST', cors)).status, 405);
    const expired = await fresh(da.id);
    store.put('previewGrants', { id: grantId(expired), expires: Date.now() - 1 });
    assert.equal((await exchange(expired)).status, 401);
    const streamCap = (await exchange(await fresh(da.id))).text;
    const deadline = Date.now() + 2000;
    store.put('previewGrants', { id: grantId(streamCap.split('/')[2]), expires: deadline });
    const streamed = await new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port: preview.address().port, ca: readFileSync(cert),
        servername: 'preview.test', path: streamCap + 'stream', headers: { Host: host, ...cors } }, res => {
        let count = 0;
        res.on('data', () => count++);
        res.on('error', () => {}); // expected when a live response is cut off
        res.on('close', () => resolve({ count, status: res.statusCode, complete: res.complete, at: Date.now() }));
      });
      req.setTimeout(5000, () => req.destroy(Error('Streaming test timed out')));
      // Inactivity cannot catch a broken deadline while ticks keep arriving.
      const guard = setTimeout(() => req.destroy(Error('Live stream outlasted its deadline')), 4500);
      req.on('close', () => clearTimeout(guard));
      req.on('error', reject).end();
    });
    assert.equal(streamed.status, 200);
    assert.ok(streamed.count >= 2, 'stream was active before expiry');
    assert.equal(streamed.complete, false, 'stream was cut off before upstream completion');
    assert.ok(streamed.at >= deadline - 100 && streamed.at < deadline + 1500, 'stream closed at capability expiry');
    assert.equal((await wire(streamCap + 'data', 'GET', cors)).status, 401);
    // Keep eight relays busy at headers/body, not just pending HTTP requests.
    // Use two capabilities for the same deployment to verify the shared budget.
    const budget = await deploy('budget', 'e'.repeat(64));
    const budgetCap = (await exchange(await fresh(budget.row.id))).text;
    const shortBudgetCap = (await exchange(await fresh(budget.row.id))).text;
    const clients = [];
    async function hold(cap, key) {
      const ready = Promise.withResolvers();
      const done = Promise.withResolvers();
      const req = https.request({ host: '127.0.0.1', port: preview.address().port, ca: readFileSync(cert),
        servername: 'preview.test', path: cap + 'hold?' + key, headers: { Host: host, ...cors } }, res => {
        res.once('data', () => ready.resolve(res.statusCode));
        res.on('error', () => {});
        res.on('close', done.resolve);
      });
      req.on('error', ready.reject);
      clients.push(req);
      req.end();
      assert.equal(await ready.promise, 200);
      return { req, done: done.promise };
    }
    async function recovered() {
      for (let i = 0; i < 80; i++) {
        const result = await wire(budgetCap + 'data', 'GET', cors);
        if (result.status !== 503) return result.status;
        await Bun.sleep(50);
      }
      throw Error('Saturated deployment did not recover its relay capacity');
    }
    try {
      const long = await Promise.all(Array.from({ length: 7 }, (_, i) => hold(budgetCap, i)));
      const shortDeadline = Date.now() + 3000;
      store.put('previewGrants', { id: grantId(shortBudgetCap.split('/')[2]), expires: shortDeadline });
      const short = await hold(shortBudgetCap, 'short');
      const saturated = [...attempts];
      assert.equal((await wire(budgetCap + 'data', 'GET', cors)).status, 503);
      assert.deepEqual(attempts, saturated, 'excess request must not contact Docker');
      assert.equal((await wire(replacementCap + 'data', 'GET', cors)).status, 200, 'a peer has its own budget');
      const shortExec = [...execs.values()].find(exec => exec.cmd[6] === '/hold?short');
      assert.ok(shortExec);
      short.req.destroy();
      await short.done;
      await Bun.sleep(Math.max(0, shortDeadline - Date.now()) + 2250);
      assert.equal(shortExec.attachClosed, true, 'the cleanup drain has a bounded lifetime');
      assert.ok(held.has('/hold?short'), 'the exec survived HTTP disconnect and expiry');
      assert.equal((await wire(budgetCap + 'data', 'GET', cors)).status, 503, 'elapsed deadline is not proof of exit');
      held.get('/hold?short').end();
      assert.equal(await recovered(), 200, 'capacity returns after the daemon confirms exit');
      const rejected = await wire(budgetCap + 'hold?rejected', 'GET', cors);
      assert.equal(rejected.status, 502, 'unsupported streaming response rejected without waiting for relay exit');
      assert.doesNotMatch(rejected.text, /ready/);
      assert.equal((await wire(budgetCap + 'data', 'GET', cors)).status, 503);
      assert.equal([...execs.values()].find(exec => exec.cmd[6] === '/hold?rejected')?.attachClosed, undefined);
      held.get('/hold?rejected').end('output after rejection');
      assert.equal(await recovered(), 200, 'capacity returns after cooperative rejection without redeploy');

      const again = await hold(budgetCap, 'again');
      again.req.destroy();
      await again.done;
      assert.equal((await wire(budgetCap + 'data', 'GET', cors)).status, 503);
      assert.equal([...execs.values()].find(exec => exec.cmd[6] === '/hold?again')?.attachClosed, undefined);
      held.get('/hold?again').end('output after disconnect');
      assert.equal(await recovered(), 200, 'capacity returns after cooperative disconnect without redeploy');
      for (let i = 0; i < long.length; i++) held.get('/hold?' + i).end();
      await Promise.all(long.map(client => client.done));
    } finally {
      for (const response of held.values()) response.end();
      for (const req of clients) req.destroy();
    }
    console.log('PASS: fixed relay saturation, bounded drain, and Docker-confirmed recovery after streaming rejection and disconnect');
    const oldInstance = await fresh(da.id);
    store.put('deployments', { id: da.id, previewInstance: randomUUID() });
    assert.equal((await exchange(oldInstance)).status, 401);
    assert.equal((await wire(aCapability + 'data', 'GET', cors)).status, 401);
    const shortCap = (await exchange(await fresh(da.id))).text;
    store.put("previewGrants", { id: grantId(shortCap.split("/")[2]), expires: Date.now() - 1 });
    assert.equal((await wire(shortCap + "data", "GET", cors)).status, 401);
    const stale = await fresh(da.id);
    const staleCap = (await exchange(await fresh(da.id))).text;
    assert.equal((await settings('https://isolated.test', ownerHeaders, 'origin')).statusCode, 200);
    assert.equal((await settings(origin)).statusCode, 200);
    assert.equal((await exchange(stale)).status, 401);
    assert.equal((await wire(staleCap + 'data', 'GET', cors)).status, 401);
    const access = store.redeemInvite(store.issueInvite(undefined, 'viewer', [project.id]).token, 'Member');
    const allowed = await issue(da.id, { ...ownerHeaders, authorization: `Bearer ${access.token}` });
    assert.equal(allowed.statusCode, 200);
    const memberCap = (await exchange(secret(allowed.json().url))).text;
    store.put('users', { id: access.user.id, projects: [] });
    assert.equal((await wire(memberCap + 'data', 'GET', cors)).status, 401);
    console.log('PASS: fixed Settings, exact Host/Origin/metadata, grant replay/target/generation/revocation, stale-port denial, live stream cutoff, header and method allowlists');

    chrome = spawn(process.env.CHROME_BIN, ['--headless', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${join(dir, 'chrome')}`, '--remote-debugging-port=0',
      '--host-resolver-rules=MAP preview.test 127.0.0.1, MAP dashboard.test 127.0.0.1', '--no-proxy-server',
      `--ignore-certificate-errors-spki-list=${spki}`, '--disable-dev-shm-usage', '--no-sandbox', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const debugPort = await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(Error('Chromium did not start')), 10000);
      chrome.stderr.on('data', b => { log += b; const m = /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(log); if (m) { clearTimeout(timer); resolve(m[1]); } });
      chrome.on('error', err => { clearTimeout(timer); reject(err); });
    });
    const debug = `http://127.0.0.1:${debugPort}`;
    const tabs = [];
    async function tab(url) {
      const page = await fetch(`${debug}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      tabs.push(ws);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
      let seq = 0;
      const pending = new Map();
      ws.onmessage = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== undefined) { pending.get(msg.id)?.(msg); pending.delete(msg.id); }
      };
      const send = async (method, params = {}) => {
        const id = ++seq;
        const reply = await new Promise(resolve => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
        if (reply.error) throw Error(reply.error.message);
        return reply.result;
      };
      const evaluate = async expression => {
        const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
        return reply.result.value;
      };
      await send('Network.enable');
      await send('Page.navigate', { url });
      return { send, evaluate };
    }
    async function until(fn, label) {
      for (let i = 0; i < 80; i++) {
        const value = await fn().catch(() => undefined);
        if (value) return value;
        await Bun.sleep(125);
      }
      throw Error(`Timed out: ${label}; fixture paths: ${requests.map(r => `${r.name}:${r.path}`).join(', ')}`);
    }
    function result(stage) {
      for (const r of requests.filter(r => r.name === 'A' && r.path?.startsWith('/result?'))) {
        const params = new URLSearchParams(r.path.split('?')[1]);
        if (params.get('stage') === stage) return JSON.parse(params.get('data'));
      }
    }
    const dashboard = await tab(dash);
    await until(() => dashboard.evaluate(`location.origin === ${JSON.stringify(dash)}`), 'dashboard is loaded');
    const openFromDashboard = async id => {
      const link = await dashboard.evaluate(`fetch('/api/deployments/${id}/link', {method:'POST',
        headers:{authorization:${JSON.stringify(`Bearer ${owner.token}`)}}}).then(r => r.json()).then(r => r.url)`);
      assert.equal(new URL(link).origin, origin);
      return tab(link);
    };
    try {
      const b = await openFromDashboard(db.id);
      peerPath = await until(() => b.evaluate(`document.querySelector('iframe')?.getAttribute('src')`), 'authorized B iframe');
      await until(async () => requests.some(r => r.name === 'B' && r.path === '/data'), 'B rendered');
      protectedGrant = await fresh(da.id);
      const a = await openFromDashboard(da.id);
      const cap = await until(() => a.evaluate(`document.querySelector("iframe")?.getAttribute("src")`), "authorized A iframe");
      const upgraded = await new Promise((resolve, reject) => {
        const req = https.request({ host: "127.0.0.1", port: preview.address().port, ca: readFileSync(cert),
          servername: "preview.test", path: cap + "socket", headers: { Host: host, Origin: "null", Connection: "Upgrade",
            Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } });
        req.on("upgrade", (_res, sock) => { sock.destroy(); resolve(true); });
        req.on("response", res => { res.resume(); resolve(false); });
        req.on("error", err => err.code === "ECONNRESET" ? resolve(false) : reject(err)).end();
      });
      assert.equal(upgraded, false);
      assert.ok(!requests.some(r => r.path === "UPGRADE"), "upgrade never reached upstream");
      const loaded = await until(async () => result('load'), 'opaque SPA JS, stylesheet and API');
      assert.deepEqual(loaded, { origin: 'null', referrer: '', own: { deployment: 'A' }, css: 'rgb(1, 2, 3)',
        parent: true, storage: true, cookie: true, sw: true, peerFetch: true, peerImport: true, control: true, dashboard: true, post: true });
      assert.equal(requests.filter(r => r.name === 'B' && r.path === '/data').length, 1, 'peer was not contacted by A');
      assert.ok(requests.some(r => r.name === 'A' && r.path === '/assets/pixel.svg'), 'relative CSS image loaded');
      assert.equal((await exchange(protectedGrant)).status, 200, 'opaque frame cannot consume valid control grant');
      assert.deepEqual(await a.evaluate(`({hash:location.hash,sandbox:document.querySelector('iframe').getAttribute('sandbox'),cookie:document.cookie})`),
        { hash: '', sandbox: 'allow-scripts', cookie: '' });
      // A background Chromium tab can receive pointer events over CDP but lack
      // keyboard focus. Activate it before exercising real canvas input.
      await a.send('Page.bringToFront');
      await until(() => a.evaluate('document.hasFocus()'), 'A preview tab focused');
      const point = await a.evaluate(`(() => {const r=document.querySelector('iframe').getBoundingClientRect();return {x:r.x+25,y:r.y+25};})()`);
      const click = async count => {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await a.send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: count });
        }
      };
      await click(1);
      assert.deepEqual(await until(async () => result('pointer'), 'canvas painted with pointer input'), [255, 0, 0, 255]);
      await a.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', text: 'k' });
      assert.equal(await until(async () => result('key'), 'canvas keyboard input'), 'k');
      await click(2);
      await until(async () => result('navigation'), 'workload attempted peer iframe navigation');
      // Make sure the frame's attempted navigation fails without contacting B.
      await Bun.sleep(600);
      assert.equal(requests.filter(r => r.name === 'B' && r.path === '/').length, 1);
      const direct = await tab(origin + peerPath);
      await until(() => direct.evaluate(`document.body?.textContent.includes('Unsupported preview request context')`), 'top-level workload navigation denied');
      console.log('PASS: local HTTPS Chromium one-login rendering, lazy modules, CSS/assets, read-only API, canvas pointer/keyboard, opaque peer/control/dashboard isolation');
    } finally { for (const ws of tabs) ws.close(); }
  } finally {
    if (chrome?.exitCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    for (const exec of execs.values()) if (exec.code === null) exec.child?.kill();
    for (const server of resources) { server.closeAllConnections(); server.close(); }
    store.db.close();
  }
}

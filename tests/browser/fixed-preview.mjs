#!/usr/bin/env bun
// Local HTTPS fixture. Chromium uses a fresh profile and trusts only the SPKI
// generated for the two local fixture hosts. No external DNS or infrastructure.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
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

  function upstream(name) {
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
      } else if (req.url === '/redirect') {
        res.writeHead(302, { 'location': peerPath ?? '/blocked' }); res.end();
      } else {
        res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script>throw Error("not an asset")</script>');
      }
    });
    s.on('upgrade', (_req, socket) => { requests.push({ name, path: 'UPGRADE' }); socket.destroy(); });
    resources.push(s);
    s.listen(0, '127.0.0.1');
    return once(s, 'listening').then(() => s.address().port);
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
    const da = store.put('deployments', { status: 'running', projectId: project.id, port: await upstream('A') });
    const db = store.put('deployments', { status: 'running', projectId: project.id, port: await upstream('B') });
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
    const oldInstance = await fresh(da.id);
    store.put('deployments', { id: da.id, previewInstance: 'replacement' });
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
    console.log('PASS: fixed Settings, exact Host/Origin/metadata, grant replay/expiry/target/generation/revocation, header and method allowlists');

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
    for (const server of resources) { server.closeAllConnections(); server.close(); }
    store.db.close();
  }
}

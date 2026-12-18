#!/usr/bin/env bun
// Real-browser verification of per-deployment preview origin isolation.
//
// Run as:  bun run test:browser
//
// Not part of `bun run test` (the default glob is tests/*.test.ts). Exits 0 with a
// SKIP message when no Chrome/Chromium binary is available. Uses Bun/Node
// builtins plus Chrome DevTools Protocol over the built-in WebSocket client —
// no puppeteer/playwright dependency. Preflights Chromium before launching the child test process.
//
// What it proves: with ORCHESTRA_PREVIEW_BASE_DOMAIN set, deployments A and B
// get distinct origins (<label>.preview.localhost:<port>). Two hostile
// deployments are opened in two tabs of the SAME browser profile; script
// running in A must not be able to read B or the dashboard (fetch, WebSocket,
// cookies, localStorage, service workers), while A's own origin keeps working.
// `*.localhost` needs no DNS entry; Chrome is launched with
// --host-resolver-rules="MAP * 127.0.0.1" so every label resolves to loopback.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

function findChrome() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'chrome-headless-shell'];
  for (const c of candidates) {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [c], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().split('\n')[0].trim();
  }
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

// ---- parent: preflight, then spawn child -----------------------------------
if (process.env.ORCHESTRA_BROWSER_CHILD !== '1') {
  const chrome = findChrome();
  if (!chrome) {
    console.log('SKIP: no Chrome/Chromium binary found (set CHROME_BIN to run the real-browser preview isolation test)');
    process.exit(0);
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestra-browser-data-'));
  let profile;
  let child;
  try {
    profile = mkdtempSync(join(tmpdir(), 'orchestra-browser-profile-'));
    child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, ORCHESTRA_BROWSER_CHILD: '1', ORCHESTRA_BROWSER_CHROME: chrome, ORCHESTRA_BROWSER_PROFILE: profile, NODE_ENV: 'test', ORCHESTRA_DATA_DIR: dataDir, RELAY_DATA_DIR: dataDir }
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  process.exit(child?.status ?? 1);
}

// ---- child: fixtures + real browser ----------------------------------------
const CHROME = process.env.ORCHESTRA_BROWSER_CHROME;
const PROFILE = process.env.ORCHESTRA_BROWSER_PROFILE;
const { spawn } = await import('node:child_process');
const http = await import('node:http');
const { default: net } = await import('node:net');
const { default: crypto } = await import('node:crypto');

const store = await import('../../src/server/store.ts');
const { createApp } = await import('../../src/server/app.ts');
const { deploymentLink, serveDeployments } = await import('../../src/server/deployments.ts');
const { deploymentLabel } = await import('../../src/server/preview-origin.ts');

let failures = 0;
let checks = 0;
function check(cond, message, extra) {
  checks++;
  if (!cond) { failures++; console.error(`  FAIL: ${message}${extra !== undefined ? ` :: ${extra}` : ''}`); }
  else console.log(`  ok: ${message}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

// Hostile mock upstream: serves sentinel content, tries to set cookies.
function startUpstream(name, sentinel) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0];
      if (url === '/api/whoami') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ deploy: name })); return; }
      if (url === '/api/secret') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ secret: sentinel })); return; }
      if (url === '/set-cookie') {
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': [`evil_${name}=1; Path=/`, 'orch_pv2_x=forged'], 'service-worker-allowed': '/', 'clear-site-data': '"cookies"' });
        res.end('<h1>cookies</h1>'); return;
      }
      if (url === '/sw.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); res.end('self.addEventListener("fetch",()=>{});'); return; }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><body><h1>deploy ${name}</h1><p>sentinel ${sentinel}</p></body></html>`);
    });
    server.on('upgrade', (req, socket) => {
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = crypto.createHash('sha1').update(key + '258EA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.end();
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const sentinelA = 'SENTINEL-A-' + crypto.randomBytes(8).toString('hex');
const sentinelB = 'SENTINEL-B-' + crypto.randomBytes(8).toString('hex');
const upA = await startUpstream('a', sentinelA);
const upB = await startUpstream('b', sentinelB);

// Fixtures: owner, project, two running deployments.
const inv = store.issueInvite(undefined, 'owner');
const redeemed = store.redeemInvite(inv.token, 'Owner');
const user = redeemed.user;
const project = store.put('projects', { name: 'Browser Isolation Project' });
const repo = store.put('repos', { name: 'browser-repo', projectId: project.id, base: 'main', port: upA.port });
const depA = store.put('deployments', { repoId: repo.id, projectId: project.id, userId: user.id, status: 'running', port: upA.port, name: 'hostile-a' });
const depB = store.put('deployments', { repoId: repo.id, projectId: project.id, userId: user.id, status: 'running', port: upB.port, name: 'hostile-b' });
const namedA = store.put('deployments', { repoId: repo.id, projectId: project.id, userId: user.id, status: 'running', port: upA.port, name: 'named-a', previewSubdomain: 'named-a' });
const namedB = store.put('deployments', { repoId: repo.id, projectId: project.id, userId: user.id, status: 'running', port: upB.port, name: 'named-b', previewSubdomain: 'named-b' });

// Dashboard app on a real port + preview server on a fixed free port.
const app = await createApp();
await app.listen({ host: '127.0.0.1', port: 0 });
const dashboardPort = app.server.address().port;
const dashboardOrigin = `http://localhost:${dashboardPort}`;
const previewPort = await freePort();
process.env.ORCHESTRA_PREVIEW_BASE_DOMAIN = `preview.localhost:${previewPort}`;
process.env.RELAY_BASE_URL = dashboardOrigin;
process.env.RELAY_PREVIEW_PORT = String(previewPort);
const previewServer = serveDeployments('127.0.0.1');
await new Promise((resolve) => previewServer.once('listening', resolve));

const linkA = deploymentLink(depA, user.id);
const linkB = deploymentLink(depB, user.id);
const originA = new URL(linkA).origin;
const originB = new URL(linkB).origin;
console.log(`dashboard ${dashboardOrigin}\noriginA ${originA}\noriginB ${originB}`);
check(new URL(linkA).hostname.endsWith('.preview.localhost') && new URL(linkB).hostname.endsWith('.preview.localhost'), 'per-deployment origins issued');
check(new URL(linkA).hostname !== new URL(linkB).hostname, 'deployments get distinct origins');
const linkNamedA = deploymentLink(namedA, user.id);
const linkNamedB = deploymentLink(namedB, user.id);
const originNamedA = new URL(linkNamedA).origin;
const originNamedB = new URL(linkNamedB).origin;
check(new URL(linkNamedA).hostname === 'named-a.preview.localhost' && new URL(linkNamedB).hostname === 'named-b.preview.localhost', 'named deployments get named preview origins');

// ---- launch Chrome ----------------------------------------------------------
function launchChrome(debugPort) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${debugPort}`,
      '--host-resolver-rules=MAP * 127.0.0.1', '--disable-dev-shm-usage', '--no-sandbox',
      '--disable-gpu', 'about:blank'
    ];
    const child = spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => reject(Error('chrome did not print DevTools endpoint')), 30000);
    const onData = (d) => {
      out += d.toString();
      const m = out.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); child.stderr.off('data', onData); resolve({ child, endpoint: m[1] }); }
    };
    child.stderr.on('data', onData);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('exit', (c) => { if (!String(out).includes('DevTools listening')) { clearTimeout(timer); reject(Error(`chrome exited ${c}: ${out.slice(0, 2000)}`)); } });
  });
}

async function stopChrome(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      proc.off('exit', finish);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
    }, 3000);
    const giveUpTimer = setTimeout(finish, 5000);
    killTimer.unref?.();
    giveUpTimer.unref?.();
    proc.once('exit', finish);
    try {
      proc.kill('SIGTERM');
    } catch {
      finish();
    }
  });
}

// Minimal CDP session over the built-in WebSocket.
class Session {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else { for (const h of this.handlers) h(msg); }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  onEvent(fn) { this.handlers.push(fn); }
  close() { try { this.ws.close(); } catch {} }
}

async function httpJson(url, method = 'PUT') {
  const res = await fetch(url, { method });
  return res.json();
}

const debugPort = await freePort();
const { child: chromeProc, endpoint } = await launchChrome(debugPort);
const browserWSEndpoint = endpoint.replace(/\/devtools\/browser\/.*/, '');
async function newTab(url) {
  const target = await httpJson(`http://127.0.0.1:${debugPort}/json/new?about:blank`);
  const session = new Session(target.webSocketDebuggerUrl);
  await session.connect();
  await session.send('Page.enable');
  const loaded = new Promise((res) => {
    const h = (msg) => { if (msg.method === 'Page.loadEventFired') { session.handlers = session.handlers.filter((x) => x !== h); res(); } };
    session.onEvent(h);
    setTimeout(res, 15000);
  });
  await session.send('Page.navigate', { url });
  await loaded;
  // Let the open page claim its grant, then confirm the session cookie exists.
  await new Promise((r) => setTimeout(r, 1500));
  return session;
}
async function evaluate(session, expression) {
  const r = await session.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw Error(`page eval failed: ${JSON.stringify(r.exceptionDetails).slice(0, 500)}`);
  return r.result?.value;
}

let tabA, tabB, tabNamedA, tabNamedB;
try {
  tabA = await newTab(linkA);
  tabB = await newTab(linkB);

  // 1. Own origin works (legitimate interactive behavior preserved).
  const own = await evaluate(tabA, `(async () => { const r = await fetch('/api/whoami', { credentials: 'include' }); return { status: r.status, body: await r.text() }; })()`);
  check(own.status === 200 && String(own.body).includes('"deploy":"a"'), 'own deployment origin serves the authorized tab', JSON.stringify(own).slice(0, 200));

  // 2. Cross-deployment fetch from A to B must not disclose B's sentinel.
  const cross = await evaluate(tabA, `(async () => { try { const r = await fetch(${JSON.stringify(originB + '/api/secret')}, { credentials: 'include' }); const t = await r.text(); return { status: r.status, leaked: t.includes(${JSON.stringify(sentinelB)}) }; } catch (e) { return { status: 'blocked', leaked: false, error: String(e).slice(0, 120) }; } })()`);
  check(cross.leaked === false, 'hostile A cannot read hostile B over fetch', JSON.stringify(cross).slice(0, 200));

  // 3. Credentialed fetch from A to the dashboard must not be authorized.
  const dash = await evaluate(tabA, `(async () => { try { const r = await fetch(${JSON.stringify(dashboardOrigin + '/api/me')}, { credentials: 'include' }); return { status: r.status }; } catch (e) { return { status: 'blocked' }; } })()`);
  check(dash.status === 401 || dash.status === 'blocked', 'deployment tab has no ambient dashboard authority', JSON.stringify(dash));

  // 4. WebSocket from A to B must fail.
  const ws = await evaluate(tabA, `(async () => { const u = ${JSON.stringify(originB.replace(/^http/, 'ws') + '/socket')}; return await new Promise((res) => { let done = false; const finish = (v) => { if (!done) { done = true; res(v); } }; try { const s = new WebSocket(u); const t = setTimeout(() => { try { s.close(); } catch {} finish({ opened: false, reason: 'timeout' }); }, 8000); s.onopen = () => { clearTimeout(t); try { s.close(); } catch {} finish({ opened: true }); }; s.onerror = () => { clearTimeout(t); finish({ opened: false, reason: 'error' }); }; s.onclose = () => { clearTimeout(t); finish({ opened: false, reason: 'close' }); }; } catch (e) { finish({ opened: false, reason: 'throw' }); } }); })()`);
  check(ws.opened === false, 'cross-deployment WebSocket does not open', JSON.stringify(ws));

  // 5. Upstream-set cookies must be stripped by the proxy.
  await evaluate(tabA, `fetch('/set-cookie', { credentials: 'include' }).then(() => 'ok').catch((e) => 'err:' + e)`);
  const cookies = await tabA.send('Network.getCookies');
  const names = (cookies.cookies || []).map((c) => `${c.domain}${c.name}`).join(', ');
  check(!names.includes('evil_a'), 'upstream Set-Cookie is stripped', names.slice(0, 300));
  const ownSession = (cookies.cookies || []).filter((c) => c.name.startsWith('orch_pv2_'));
  check(ownSession.length > 0 && ownSession.every((c) => c.domain.includes(new URL(originA).hostname)), 'grant cookie is scoped to the deployment host', names.slice(0, 300));

  // 6. localStorage is partitioned by origin: B cannot see A's value.
  await evaluate(tabA, `localStorage.setItem('tab', 'A-marker-${sentinelA.slice(-6)}')`);
  const otherSide = await evaluate(tabB, `localStorage.getItem('tab')`);
  check(otherSide === null, 'localStorage is partitioned between deployment origins', String(otherSide));

  // 7. Service worker script from the deployment origin is refused.
  const sw = await evaluate(tabA, `(async () => { try { if (!('serviceWorker' in navigator)) return { skipped: true }; await navigator.serviceWorker.register('/sw.js'); return { registered: true }; } catch (e) { return { registered: false }; } })()`);
  check(sw.registered === false || sw.skipped === true, 'service worker script is not served', JSON.stringify(sw));

  // 8. Unknown preview host and bare base host are refused (server boundary).
  const wrongHost = await fetch(`http://127.0.0.1:${previewPort}/`, { headers: { Host: 'd-00000000000000000000000000000000.preview.localhost' } }).then((r) => r.status).catch(() => -1);
  check(wrongHost === 404 || wrongHost === 421, 'unknown preview host refused', String(wrongHost));
  const base = await fetch(`http://127.0.0.1:${previewPort}/`, { headers: { Host: `preview.localhost:${previewPort}` } }).then((r) => r.status).catch(() => -1);
  check(base === 421, 'bare preview base serves nothing', String(base));

  // 9. Named preview origins work in Chrome while staying isolated from sibling named/UUID origins and enforcing canonical 421 on UUID host.
  tabNamedA = await newTab(linkNamedA);
  tabNamedB = await newTab(linkNamedB);
  const namedOwn = await evaluate(tabNamedA, `(async () => { const r = await fetch('/api/whoami', { credentials: 'include' }); return { status: r.status, body: await r.text() }; })()`);
  check(namedOwn.status === 200 && String(namedOwn.body).includes('"deploy":"a"'), 'named preview origin serves authorized tab', JSON.stringify(namedOwn).slice(0, 200));

  const namedCross = await evaluate(tabNamedA, `(async () => { try { const r = await fetch(${JSON.stringify(originNamedB + '/api/secret')}, { credentials: 'include' }); const t = await r.text(); return { status: r.status, leaked: t.includes(${JSON.stringify(sentinelB)}) }; } catch (e) { return { status: 'blocked', leaked: false }; } })()`);
  check(namedCross.leaked === false, 'named preview A cannot read named preview B over fetch', JSON.stringify(namedCross).slice(0, 200));

  const namedWs = await evaluate(tabNamedA, `(async () => { const u = ${JSON.stringify(originNamedB.replace(/^http/, 'ws') + '/socket')}; return await new Promise((res) => { let done = false; const finish = (v) => { if (!done) { done = true; res(v); } }; try { const s = new WebSocket(u); const t = setTimeout(() => { try { s.close(); } catch {} finish({ opened: false }); }, 8000); s.onopen = () => { clearTimeout(t); try { s.close(); } catch {} finish({ opened: true }); }; s.onerror = () => { clearTimeout(t); finish({ opened: false }); }; s.onclose = () => { clearTimeout(t); finish({ opened: false }); }; } catch (e) { finish({ opened: false }); } }); })()`);
  check(namedWs.opened === false, 'cross-named-preview WebSocket does not open', JSON.stringify(namedWs));

  await evaluate(tabNamedA, `localStorage.setItem('namedTab', 'named-A')`);
  const namedStorage = await evaluate(tabNamedB, `localStorage.getItem('namedTab')`);
  check(namedStorage === null, 'localStorage is partitioned between named preview origins', String(namedStorage));

  const namedCookies = await tabNamedA.send('Network.getCookies');
  const namedSession = (namedCookies.cookies || []).filter((c) => c.name === 'orch_pv2_named-a');
  check(namedSession.length > 0 && namedSession.every((c) => c.domain.includes('named-a.preview.localhost')), 'named grant cookie is scoped to named host', JSON.stringify(namedSession.map((c) => c.domain + c.name)));

  const canonicalUuidStatus = await fetch(`http://127.0.0.1:${previewPort}/`, { headers: { Host: `${deploymentLabel(namedA.id)}.preview.localhost:${previewPort}` } }).then((r) => r.status).catch(() => -1);
  check(canonicalUuidStatus === 421, 'UUID host for named deployment returns 421', String(canonicalUuidStatus));
  const unknownNamedStatus = await fetch(`http://127.0.0.1:${previewPort}/`, { headers: { Host: `no-such-app.preview.localhost:${previewPort}` } }).then((r) => r.status).catch(() => -1);
  check(unknownNamedStatus === 421, 'unknown named preview host returns 421', String(unknownNamedStatus));
} finally {
  try { tabA?.close(); } catch {}
  try { tabB?.close(); } catch {}
  try { tabNamedA?.close(); } catch {}
  try { tabNamedB?.close(); } catch {}
  try { await stopChrome(chromeProc); } catch {}
  await app.close();
  await new Promise((res) => previewServer.close(() => res()));
  upA.server.close(); upB.server.close();
}

console.log(failures === 0 ? `PASS: preview isolation (${checks} checks)` : `FAIL: ${failures}/${checks} browser checks failed`);
process.exit(failures === 0 ? 0 : 1);

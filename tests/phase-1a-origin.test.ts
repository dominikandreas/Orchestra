import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'orchestra-origin-'));
process.env.RELAY_DATA_DIR = root;
process.env.ORCHESTRA_DATA_DIR = root;
delete process.env.RELAY_BASE_URL;
const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { createAppContext } = await import('../src/server/routes/context.js');
const git = await import('../src/server/git.js');
afterAll(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });

test('link origins do not trust arbitrary Host headers', () => {
  const base = createAppContext().base;
  for (const host of ['attacker.test', 'localhost.attacker.test', 'localhost@attacker.test', 'localhost:99999', 'localhost/path', '127.1', 'localhost:80,evil']) {
    assert.throws(() => base({headers: {host}}));
  }
  assert.equal(base({headers:{host:'localhost:4310'}}), 'http://localhost:4310');
  assert.equal(base({headers:{host:'[::1]:4310'}}), 'http://[::1]:4310');
  process.env.RELAY_BASE_URL = 'https://trusted.example';
  try { assert.equal(base({headers:{host:'evil.example'}}), 'https://trusted.example'); }
  finally { delete process.env.RELAY_BASE_URL; }
});

test('proxy trust uses only configured proxy addresses', async () => {
  process.env.RELAY_TRUST_PROXY = '127.0.0.1';
  const app = await createApp();
  delete process.env.RELAY_TRUST_PROXY;
  app.get('/ip-test', req => ({ip: req.ip}));
  try {
    const headers = {'x-forwarded-for': '198.51.100.4'};
    assert.equal((await app.inject({url:'/ip-test', remoteAddress:'127.0.0.1', headers})).json().ip, '198.51.100.4');
    assert.equal((await app.inject({url:'/ip-test', remoteAddress:'192.0.2.1', headers})).json().ip, '192.0.2.1');
  } finally { await app.close(); }
});

test('documented ORCHESTRA_ aliases are honored with documented precedence', () => {
  const base = createAppContext().base;
  // ORCHESTRA_BASE_URL alone is sufficient for remote installations (review fix).
  process.env.ORCHESTRA_BASE_URL = 'https://orchestra.example';
  try {
    assert.equal(base({headers:{host:'evil.example'}}), 'https://orchestra.example');
    assert.equal(base({headers:{host:'localhost:4310'}}), 'https://orchestra.example');
    // ORCHESTRA_* takes precedence over the legacy RELAY_* alias (README contract).
    process.env.RELAY_BASE_URL = 'https://relay.example';
    assert.equal(base({headers:{host:'evil.example'}}), 'https://orchestra.example');
  } finally { delete process.env.ORCHESTRA_BASE_URL; delete process.env.RELAY_BASE_URL; }
  // Without either alias the loopback-only Host policy still applies.
  assert.throws(() => base({headers:{host:'evil.example'}}));
});

test('trust proxy honors ORCHESTRA_TRUST_PROXY with ORCHESTRA precedence', async () => {
  process.env.ORCHESTRA_TRUST_PROXY = '127.0.0.1';
  const app = await createApp();
  delete process.env.ORCHESTRA_TRUST_PROXY;
  app.get('/alias-ip-test', req => ({ip: req.ip}));
  try {
    const headers = {'x-forwarded-for': '198.51.100.9'};
    assert.equal((await app.inject({url:'/alias-ip-test', remoteAddress:'127.0.0.1', headers})).json().ip, '198.51.100.9');
  } finally { await app.close(); }
  // Unset: forwarded headers from a non-configured peer are not trusted.
  const app2 = await createApp();
  app2.get('/alias-ip-test', req => ({ip: req.ip}));
  try {
    assert.equal((await app2.inject({url:'/alias-ip-test', remoteAddress:'127.0.0.1', headers:{'x-forwarded-for':'198.51.100.9'}})).json().ip, '127.0.0.1');
  } finally { await app2.close(); }
  // ORCHESTRA_TRUST_PROXY takes precedence over RELAY_TRUST_PROXY.
  process.env.ORCHESTRA_TRUST_PROXY = '192.0.2.7';
  process.env.RELAY_TRUST_PROXY = '127.0.0.1';
  const app3 = await createApp();
  delete process.env.ORCHESTRA_TRUST_PROXY; delete process.env.RELAY_TRUST_PROXY;
  app3.get('/alias-ip-test', req => ({ip: req.ip}));
  try {
    // 127.0.0.1 is not in the ORCHESTRA list, so its forwarded header is ignored.
    assert.equal((await app3.inject({url:'/alias-ip-test', remoteAddress:'127.0.0.1', headers:{'x-forwarded-for':'198.51.100.9'}})).json().ip, '127.0.0.1');
  } finally { await app3.close(); }
});

test('embedded remote credentials are rejected before creating records or updating Git', async () => {
  const count = store.all('repos').length;
  for (const source of ['https://user:password@example.com/repo', 'https://token@example.com/repo', 'ssh://git:password@example.com/repo', 'https://example.com/repo?token=secret']) {
    await assert.rejects(() => git.importRepository(source, 'repo', 'project'), /must not contain/);
    await assert.rejects(() => git.updateRepositorySource({id:'missing',created:'',updated:''}, source), /must not contain/);
  }
  assert.equal(store.all('repos').length, count);
});

test('bad Host does not create an invitation', async () => {
  const app = await createApp();
  const user = store.put('users', {role:'owner', name:'Owner', projects:[]});
  store.put('devices', {userId:user.id, hash:store.hash('owner-device')});
  const before = store.all('invites').length;
  try {
    const response = await app.inject({method:'POST', url:'/api/invites', headers:{authorization:'Bearer owner-device', host:'evil.example'}, payload:{role:'viewer'}});
    assert.equal(response.statusCode, 400);
    assert.equal(store.all('invites').length, before);
    assert.equal(response.headers['cache-control'], 'no-store');
  } finally { await app.close(); }
});

test('redeem rate limit keys trusted forwarded client addresses separately', async () => {
  process.env.RELAY_TRUST_PROXY = '127.0.0.1';
  const app = await createApp();
  delete process.env.RELAY_TRUST_PROXY;
  const attempt = (ip:string) => app.inject({method:'POST', url:'/api/redeem', remoteAddress:'127.0.0.1', headers:{'x-forwarded-for':ip}, payload:{token:'invalid',name:'test'}});
  try {
    for (let i=0; i<20; i++) assert.notEqual((await attempt('198.51.100.1')).statusCode, 429);
    assert.equal((await attempt('198.51.100.1')).statusCode, 429);
    assert.notEqual((await attempt('198.51.100.2')).statusCode, 429);
  } finally { await app.close(); }
});

test('deployment WebSocket origins require the configured origin or literal loopback', async () => {
  const { validDeploymentWebSocketOrigin } = await import('../src/server/deployments.js');
  const req = (origin: string | undefined, host = 'localhost:4310') => ({ headers: { origin, host } } as any);
  assert.equal(validDeploymentWebSocketOrigin(req('http://localhost:4310'), false), true);
  assert.equal(validDeploymentWebSocketOrigin(req('http://evil.example', 'evil.example'), false), false);
  assert.equal(validDeploymentWebSocketOrigin(req(undefined), false), false);
  process.env.RELAY_BASE_URL = 'https://dashboard.example';
  process.env.RELAY_PREVIEW_URL = 'https://preview.example';
  try {
    assert.equal(validDeploymentWebSocketOrigin(req('https://dashboard.example'), false), true);
    assert.equal(validDeploymentWebSocketOrigin(req('https://evil.example', 'dashboard.example'), false), false);
    assert.equal(validDeploymentWebSocketOrigin(req('https://dashboard.example'), true), false);
    assert.equal(validDeploymentWebSocketOrigin(req('https://preview.example'), true), true);
    assert.equal(validDeploymentWebSocketOrigin(req('null'), true), false);
  } finally { delete process.env.RELAY_BASE_URL; delete process.env.RELAY_PREVIEW_URL; }
});

test('WebSocket handshakes enforce origin and grant on both deployment ingress servers', async () => {
  const http = await import('node:http');
  const net = await import('node:net');
  const { createHash } = await import('node:crypto');
  const { serveDeployments } = await import('../src/server/deployments.js');
  const upstream = http.createServer();
  let upgrades = 0;
  upstream.on('upgrade', (req, socket) => {
    upgrades++;
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const user = store.put('users', {role:'owner', name:'WS owner', projects:[]});
  const deployment = store.put('deployments', {userId:user.id, projectId:'ws-project', status:'running', port:(upstream.address() as any).port});
  const secret = 'ws-grant';
  store.put('previewGrants', {userId:user.id, deploymentId:deployment.id, hash:store.hash(secret), expires:Date.now()+60000});
  process.env.RELAY_ALLOW_SAME_ORIGIN_PREVIEW = '1';
  process.env.RELAY_BASE_URL = 'https://dashboard.example';
  process.env.RELAY_PREVIEW_URL = 'https://preview.example';
  process.env.RELAY_PREVIEW_PORT = '0';
  const app = await createApp();
  let isolated: ReturnType<typeof serveDeployments> | undefined;
  try {
    await app.listen({host:'127.0.0.1', port:0});
    isolated = serveDeployments('127.0.0.1');
    await new Promise<void>((resolve, reject) => { isolated!.once('listening', resolve); isolated!.once('error', reject); });
    const request = (port:number, path:string, cookie:string, origin?:string) => new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(
        `GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookie}\r\n${origin ? `Origin: ${origin}\r\n` : ''}\r\n`));
      let data = '';
      socket.setTimeout(3000, () => socket.destroy(new Error('WebSocket handshake timed out')));
      socket.on('data', chunk => { data += chunk; });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });
    for (const [port, path, cookie, origin] of [
      [(app.server.address() as any).port, `/deployment/${deployment.id}/ws`, `relay_deployment_${deployment.id}=${secret}`, 'https://dashboard.example'],
      [(isolated.address() as any).port, '/ws', `relay_deployment=${secret}`, 'https://preview.example']
    ] as [number,string,string,string][]) {
      const accepted = await request(port,path,cookie,origin);
      assert.match(accepted, /101 Switching Protocols/);
      assert.match(accepted, /sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
      assert.doesNotMatch(await request(port,path,cookie,'https://evil.example'), /101 Switching Protocols/);
      assert.doesNotMatch(await request(port,path,cookie), /101 Switching Protocols/);
      assert.doesNotMatch(await request(port,path,'invalid=1',origin), /101 Switching Protocols/);
    }
    assert.equal(upgrades, 2);
  } finally {
    if (isolated) await new Promise<void>(resolve => isolated!.close(() => resolve()));
    await app.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    delete process.env.RELAY_ALLOW_SAME_ORIGIN_PREVIEW;
    delete process.env.RELAY_BASE_URL;
    delete process.env.RELAY_PREVIEW_URL;
    delete process.env.RELAY_PREVIEW_PORT;
  }
});

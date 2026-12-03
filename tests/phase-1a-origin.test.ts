import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'orchestra-origin-'));
process.env.RELAY_DATA_DIR = root;
delete process.env.RELAY_BASE_URL;
const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { createAppContext } = await import('../src/server/routes/context.js');
const git = await import('../src/server/git.js');
after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });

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

import { test, afterAll, beforeAll } from 'bun:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// Read-only worker credential refresh over authenticated owner IPC.
// All credentials below are synthetic fixtures; no live provider is contacted.
const { root, dataDir } = await createTempRoot('relay-cred-ipc-test-');
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');

const store = await import('../src/server/store.js');
const capsMod = await import('../src/server/owner-caps.js');
const clientMod = await import('../src/server/owner-client.js');
const ipcMod = await import('../src/server/owner-ipc.js');
const providersMod = await import('../src/server/providers.js');

let socketPath: string;
let stopIpc: (() => Promise<void>) | undefined;
const cliToken = `test-cli-token-cred-${Date.now()}`;
const seenMessages: string[] = [];
const SECRET_MARK = 'synthetic-';
const redactSecrets = (v: unknown) => String(v ?? '').split(SECRET_MARK).join('[redacted]');

// Runs a worker script WITHOUT blocking the event loop: the owner IPC server
// lives in this process, so a blocking wait (execFileSync) would starve it and
// every workerCall would time out. Rejects with redacted stderr (the eval
// source embeds synthetic secrets, so raw stderr must never reach assertions).
async function runWorker(script: string, auth: { jobId: string; token: string }, extra: Record<string, string> = {}): Promise<string> {
  let r: { stdout: string; stderr: string };
  try {
    r = await execFileAsync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: workerEnv(auth, extra) as any,
      timeout: 120000,
    });
  } catch (e: any) {
    const tail = redactSecrets(e?.stderr || e?.stdout || e?.message || e).slice(-800);
    throw new Error(`worker exited code ${e?.code ?? '?'}: ${tail}`);
  }
  if (redactSecrets(r.stderr) !== r.stderr) throw new Error('worker stderr leaked credential material');
  return r.stdout;
}

let owner: any;
let project: any;
let repo: any;
let seq = 0;

function expiredOauth(tag: string) {
  return { type: 'oauth' as const, refresh: `${SECRET_MARK}refresh-${tag}`, access: `${SECRET_MARK}access-old-${tag}`, expires: Date.now() - 60000 };
}
function freshOauth(tag: string) {
  return { type: 'oauth' as const, refresh: `${SECRET_MARK}refresh-${tag}`, access: `${SECRET_MARK}access-new-${tag}`, expires: Date.now() + 3600000 };
}
function readSecret(connId: string): any {
  const row = store.get('connections', connId);
  return row?.secret ? store.decrypt(row.secret) : undefined;
}

async function makeFixture(tag: string, opts: { status?: string; provider?: string; shared?: boolean } = {}) {
  seq += 1;
  const conn = store.put('connections', {
    name: `Synthetic ${tag} ${seq}`,
    provider: opts.provider || 'openai',
    shared: opts.shared !== false,
    projects: [project.id],
    ownerId: owner.id,
    status: opts.status || 'connected',
    secret: opts.status === 'disconnected' ? null : store.encrypt(expiredOauth(`${tag}-${seq}`)),
  });
  const job = store.put('jobs', {
    repoId: repo.id, projectId: project.id, agentId: 'a', authorId: owner.id,
    title: `cred job ${tag} ${seq}`, prompt: 'p', status: 'running',
    connectionId: conn.id, provider: opts.provider || 'openai',
  });
  const token = capsMod.grantJobCapability({
    jobId: job.id, authorId: owner.id, projectId: project.id, repoId: repo.id,
    kind: 'implement', connectionId: conn.id, tools: [], hostTerminal: false,
  });
  return { conn, job, auth: { kind: 'job' as const, jobId: job.id, token } };
}

async function statusOf(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e: any) {
    seenMessages.push(String(e?.message || e));
    return Number(e?.status) || -1;
  }
}

beforeAll(async () => {
  socketPath = clientMod.ownerSocketPath(store.dataDir);
  stopIpc = (await ipcMod.startOwnerIpc(socketPath, cliToken)).stop;
  owner = store.put('users', { name: 'Cred Owner', role: 'owner' });
  project = store.put('projects', { name: 'Cred Project' });
  repo = store.put('repos', { name: 'cred-repo', projectId: project.id, base: 'main' });
});

afterAll(async () => {
  await stopIpc?.().catch(() => {});
  capsMod.revokeAllJobCapabilities();
  try { store.db.close(); } catch {}
  await cleanupTempRoot(root, undefined);
});

test('owner lease/commit round-trips a synthetic refresh and releases the lock', async () => {
  const fx = await makeFixture('roundtrip');
  const lease: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.ok(lease.leaseId);
  assert.equal(lease.credential.access, `${SECRET_MARK}access-old-roundtrip-${seq}`);
  const commit: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialCommit', {
    connectionId: fx.conn.id, providerId: 'openai', leaseId: lease.leaseId, changed: true, next: freshOauth('roundtrip'),
  });
  assert.equal(commit.changed, true);
  assert.equal(commit.credential.access, `${SECRET_MARK}access-new-roundtrip`);
  assert.equal(readSecret(fx.conn.id).access, `${SECRET_MARK}access-new-roundtrip`);
  assert.equal(store.get('locks', `credential:${fx.conn.id}`), undefined);
});

test('concurrent leases serialize: second fails busy until the first commits', async () => {
  const fx = await makeFixture('busy');
  const first: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' })), 409);
  await clientMod.ownerCall(socketPath, fx.auth, 'credentialCommit', {
    connectionId: fx.conn.id, providerId: 'openai', leaseId: first.leaseId, changed: true, next: freshOauth('busy'),
  });
  const second: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.ok(second.leaseId);
  await clientMod.ownerCall(socketPath, fx.auth, 'credentialRelease', { connectionId: fx.conn.id, providerId: 'openai', leaseId: second.leaseId });
});

test('a stale base cannot overwrite a newer credential', async () => {
  const fx = await makeFixture('stale');
  const lease: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  // Owner-side refresh lands first (newer credential, same lock key untouched).
  const cur = store.get('connections', fx.conn.id);
  store.put('connections', { ...cur, secret: store.encrypt(freshOauth('stale-owner')), status: 'connected' });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialCommit', {
    connectionId: fx.conn.id, providerId: 'openai', leaseId: lease.leaseId, changed: true, next: freshOauth('stale-worker'),
  })), 409);
  assert.equal(readSecret(fx.conn.id).access, `${SECRET_MARK}access-new-stale-owner`);
});

test('expired leases and foreign releases fail safely without disturbing the holder', async () => {
  const fx = await makeFixture('expiry');
  const lease: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  const key = `credential:${fx.conn.id}`;
  const row = store.get('locks', key);
  store.put('locks', { ...row, expires: Date.now() - 1 });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialCommit', {
    connectionId: fx.conn.id, providerId: 'openai', leaseId: lease.leaseId, changed: true, next: freshOauth('expiry'),
  })), 410);
  // A release with a wrong lease id is a no-op and never clears the holder's lock.
  store.put('locks', { id: key, owner: 'other-holder', expires: Date.now() + 60000, jobId: fx.job.id, baseHash: 'x' });
  const rel: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialRelease', { connectionId: fx.conn.id, providerId: 'openai', leaseId: 'wrong-lease' });
  assert.equal(rel.ok, true);
  assert.equal(store.get('locks', key)?.owner, 'other-holder');
  store.del('locks', key);
  // Invalid credential shapes are rejected without writing.
  const lease2: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialCommit', {
    connectionId: fx.conn.id, providerId: 'openai', leaseId: lease2.leaseId, changed: true, next: { bogus: 1 },
  })), 400);
  await clientMod.ownerCall(socketPath, fx.auth, 'credentialRelease', { connectionId: fx.conn.id, providerId: 'openai', leaseId: lease2.leaseId });
});

test('cross-connection, provider mismatch, revoked author and dead connections are rejected', async () => {
  const fx = await makeFixture('scope');
  const other = await makeFixture('scope-other');
  // Capability is bound to its own connection.
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, other.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' })), 403);
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: other.conn.id, providerId: 'openai' })), 403);
  // Provider mismatch.
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'anthropic' })), 403);
  // Unknown op stays unknown.
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialHack', {})), 400);
  // Revoked author stops writes immediately.
  store.put('users', { ...owner, disabled: true });
  try {
    assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' })), 403);
  } finally {
    store.put('users', { ...owner, disabled: false });
  }
  // Disconnected connection is not usable.
  const dead = await makeFixture('dead', { status: 'disconnected' });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, dead.auth, 'credentialLease', { connectionId: dead.conn.id, providerId: 'openai' })), 403);
  // Revoked capability stops working.
  capsMod.revokeJobCapability(other.job.id);
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, other.auth, 'credentialLease', { connectionId: other.conn.id, providerId: 'openai' })), 403);
});

test('owner delete serializes against live leases and clears the secret', async () => {
  const fx = await makeFixture('delete');
  const lease: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialLease', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.equal(await statusOf(clientMod.ownerCall(socketPath, fx.auth, 'credentialDelete', { connectionId: fx.conn.id, providerId: 'openai' })), 409);
  await clientMod.ownerCall(socketPath, fx.auth, 'credentialRelease', { connectionId: fx.conn.id, providerId: 'openai', leaseId: lease.leaseId });
  const done: any = await clientMod.ownerCall(socketPath, fx.auth, 'credentialDelete', { connectionId: fx.conn.id, providerId: 'openai' });
  assert.equal(done.ok, true);
  const row = store.get('connections', fx.conn.id);
  assert.equal(row?.secret, null);
  assert.equal(row?.status, 'disconnected');
});

test('writable-owner modify path still persists directly', async () => {
  const fx = await makeFixture('direct');
  const cs = providersMod.credentialStore(fx.conn.id);
  const out = await cs.modify('openai', async (cur: any) => {
    assert.equal(cur.access, `${SECRET_MARK}access-old-direct-${seq}`);
    return freshOauth('direct');
  });
  assert.ok(out && out.type === 'oauth');
  assert.equal(out.access, `${SECRET_MARK}access-new-direct`);
  assert.equal(readSecret(fx.conn.id).access, `${SECRET_MARK}access-new-direct`);
});

function workerEnv(auth: { jobId: string; token: string }, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    ...extra,
    ORCHESTRA_DATA_DIR: dataDir,
    RELAY_DATA_DIR: dataDir,
    RELAY_STORE_ROLE: 'readonly',
    ORCHESTRA_JOB_ID: auth.jobId,
    ORCHESTRA_JOB_TOKEN: auth.token,
    ORCHESTRA_OWNER_SOCKET: socketPath,
  };
}

test('an actual read-only worker refreshes credentials via owner IPC without direct writes', async () => {
  const fx = await makeFixture('worker');
  const script = [
    `const store = await import(${JSON.stringify(join(repoRoot, 'src/server/store.js'))});`,
    `const providers = await import(${JSON.stringify(join(repoRoot, 'src/server/providers.ts'))});`,
    `let blocked = false;`,
    `try { store.put('devices', { id: 'direct-write-attempt' }); } catch (e) { blocked = e && e.name === 'StoreReadOnlyError'; }`,
    `if (!blocked) { console.log('DIRECT-WRITE-NOT-BLOCKED'); process.exit(1); }`,
    `const cs = providers.credentialStore(${JSON.stringify(fx.conn.id)});`,
    `const out = await cs.modify('openai', async (cur) => {`,
    ` if (!cur || cur.type !== 'oauth') throw Error('expected leased base credential');`,
    ` return { type: 'oauth', refresh: '${SECRET_MARK}refresh-worker', access: '${SECRET_MARK}access-worker', expires: Date.now() + 3600000 };`,
    `});`,
    `if (!out || out.access !== '${SECRET_MARK}access-worker') { console.log('MODIFY-MISMATCH'); process.exit(1); }`,
    `console.log('WORKER-MODIFY-OK');`,
    `try { store.db.close(); } catch {}`,
  ].join('\n');
  const out = await runWorker(script, fx.auth);
  seenMessages.push(out);
  assert.match(out, /WORKER-MODIFY-OK/);
  assert.equal(readSecret(fx.conn.id).access, `${SECRET_MARK}access-worker`);
  assert.equal(store.get('locks', `credential:${fx.conn.id}`), undefined);
});

test('a read-only worker can delete (logout) via owner IPC', async () => {
  const fx = await makeFixture('worker-del');
  const script = [
    `const providers = await import(${JSON.stringify(join(repoRoot, 'src/server/providers.ts'))});`,
    `const cs = providers.credentialStore(${JSON.stringify(fx.conn.id)});`,
    `await cs.delete('openai');`,
    `console.log('WORKER-DELETE-OK');`,
  ].join('\n');
  const out = await runWorker(script, fx.auth);
  seenMessages.push(out);
  assert.match(out, /WORKER-DELETE-OK/);
  const row = store.get('connections', fx.conn.id);
  assert.equal(row?.secret, null);
  assert.equal(row?.status, 'disconnected');
});

test('concurrent read-only workers serialize refreshes into a single write', async () => {
  const fx = await makeFixture('race');
  const marker = join(dataDir, `refresh-marker-${Date.now()}`);
  writeFileSync(marker, '');
  const scriptFor = (tag: string) => [
    `const fs = await import('node:fs');`,
    `const providers = await import(${JSON.stringify(join(repoRoot, 'src/server/providers.ts'))});`,
    `const cs = providers.credentialStore(${JSON.stringify(fx.conn.id)});`,
    `await cs.modify('openai', async (cur) => {`,
    ` if (cur && cur.type === 'oauth' && cur.expires > Date.now()) return undefined;`,
    ` fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(tag)} + '\\n');`,
    ` return { type: 'oauth', refresh: '${SECRET_MARK}refresh-' + ${JSON.stringify(tag)}, access: '${SECRET_MARK}access-' + ${JSON.stringify(tag)}, expires: Date.now() + 3600000 };`,
    `});`,
    `console.log('WORKER-DONE');`,
  ].join('\n');
  const runOne = (tag: string) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, ['-e', scriptFor(tag)], { env: workerEnv(fx.auth) as any });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => { out += b.toString(); });
    child.stderr.on('data', (b) => { err += b.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
  const [a, b] = await Promise.all([runOne('race-a'), runOne('race-b')]);
  seenMessages.push(a.out, b.out);
  assert.equal(a.code, 0, `race-a failed: ${redactSecrets(a.err).slice(-800)}`);
  assert.equal(b.code, 0, `race-b failed: ${redactSecrets(b.err).slice(-800)}`);
  assert.match(a.out, /WORKER-DONE/);
  assert.match(b.out, /WORKER-DONE/);
  const marks = readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(marks.length, 1);
  const final = readSecret(fx.conn.id);
  assert.equal(final.access, `${SECRET_MARK}access-${marks[0]}`);
  assert.equal(store.get('locks', `credential:${fx.conn.id}`), undefined);
});

test('no error, event or IPC surface leaks credential material', () => {
  for (const m of seenMessages) {
    assert.ok(!m.includes(SECRET_MARK), `leaked credential material in: ${m.slice(0, 200)}`);
  }
});

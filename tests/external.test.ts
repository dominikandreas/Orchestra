import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
const dir = await mkdtemp(join(tmpdir(), 'external-test-'));
process.env.RELAY_DATA_DIR = join(dir, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
const store = await import('../src/server/store.js'),
  git = await import('../src/server/git.js'),
  external = await import('../src/server/external.js');
const { createApp } = await import('../src/server/app.js');
const { assertCleanCheckout, updateCheckout } = await import('../src/server/external-checkout.js');
let app: any, owner: any, viewer: any, operator: any, outsider: any, project: any, repo: any, sha: string;
const source = join(dir, 'source');
const request = (method: string, url: string, who = owner, payload?: any) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, payload });
const identity = (role: string, projects: string[] = []) =>
  store.redeemInvite(store.issueInvite(undefined, role, projects).token, role);
const spec = (
  content = 'export default async input => ({operation:input.operation,healthy:true});',
  checkoutPaths: string[] = []
) => ({ content, notes: 'Fixture. Read handlers have no side effects; deploy behavior reviewed explicitly.', checkoutPaths });
const draft = (d: any, s = spec()) => external.saveConnectionDraft(d.id, s, owner.user);
const approve = (d: any, c: any) => external.approveConnection(d.id, c.digest, owner.user);
const link = () =>
  store.put('externalDeployments', {
    projectId: project.id,
    repoId: repo.id,
    name: 'Fixture',
    status: 'authoring',
    policy: 'manual'
  });
async function finish(id: string) {
  for (let i = 0; i < 400; i++) {
    const o = store.get('externalOperations', id)!;
    if (!['ready', 'running', 'cancelling'].includes(o.status)) return o;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error('Fixture operation did not finish');
}
beforeAll(async () => {
  app = await createApp();
  owner = identity('owner');
  project = store.put('projects', { name: 'External' });
  viewer = identity('viewer', [project.id]);
  operator = identity('operator', [project.id]);
  outsider = identity('operator');
  await git.command('git', ['init', '-b', 'main', source]);
  await git.git(source, 'config', 'user.name', 'Tests');
  await git.git(source, 'config', 'user.email', 'test@example.com');
  await writeFile(join(source, 'file'), 'initial');
  await git.git(source, 'add', '.');
  await git.git(source, 'commit', '-m', 'initial');
  repo = await git.importRepository(source, 'Fixture', project.id);
  sha = await git.git(repo.path, 'rev-parse', 'HEAD');
});
afterAll(async () => {
  external.shutdownExternalOperations();
  await app.close();
  await rm(dir, { recursive: true, force: true });
});
test('prompt onboarding is admin-only, durable, tracked, and never executes host code', async () => {
  const payload = {
    repoId: repo.id,
    name: 'Existing service',
    prompt: 'Link only. No restart. Inspect an existing host service.'
  };
  for (const who of [viewer, operator, outsider])
    assert.equal((await request('POST', '/api/external-deployments', who, payload)).statusCode, 403);
  const r = await request('POST', '/api/external-deployments', owner, payload);
  assert.equal(r.statusCode, 200, r.body);
  const d = r.json(),
    j = store.get('jobs', d.jobId)!;
  assert.equal(j.kind, 'deployment_connection');
  assert.equal(j.deploymentId, d.id);
  assert.equal(j.prompt, payload.prompt);
  assert.equal(j.status, 'blocked');
  assert.equal(d.policy, 'manual');
  assert.equal(store.all('externalOperations').length, 0);
  assert.equal((await request('GET', `/api/external-deployments/${d.id}`, outsider)).statusCode, 403);
  assert.equal((await request('POST', `/api/jobs/${j.id}/action`, operator, { action: 'resume' })).statusCode, 403);
  assert.equal(
    (await request('POST', '/api/jobs', owner, { repoId: repo.id, kind: 'deployment_connection', title: 'Bypass', prompt: 'No' }))
      .statusCode,
    400
  );
  store.put('jobs', { id: j.id, status: 'running' });
  const c = external.saveConnectionDraft(d.id, spec(), owner.user, j.id);
  assert.equal(c.jobId, j.id);
  assert.equal(store.all('externalOperations').length, 0);
  const db = new Database(join(dir, 'data', 'relay.sqlite'));
  const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get('externalConnections', c.id) as any;
  assert.equal(JSON.parse(row.data).digest, c.digest);
  db.close();
  store.put('jobs', { id: j.id, status: 'cancelled' });
  assert.throws(() => external.saveConnectionDraft(d.id, spec(), owner.user, j.id), /no longer current/);
  const state = (await request('GET', '/api/state', viewer)).json();
  assert.ok(state.externalDeployments.some((x: any) => x.id === d.id));
  assert.equal((await request('GET', '/api/state', outsider)).json().externalDeployments.length, 0);
});
test('exact-content approval covers manifest, blocks all execution, and revisions invalidate it', async () => {
  const d = link(),
    c = draft(d);
  await assert.rejects(() => external.requestExternalOperation(d.id, { operation: 'status' }, viewer.user), /Exact-content/);
  assert.equal(
    (await request('POST', `/api/external-deployments/${d.id}/approve`, operator, { digest: c.digest })).statusCode,
    403
  );
  assert.throws(() => external.approveConnection(d.id, '0'.repeat(64), owner.user), /changed/);
  approve(d, c);
  const next = draft(d, spec(c.content, [source]));
  assert.notEqual(next.digest, c.digest);
  assert.equal(store.get('externalDeployments', d.id)?.approvedDigest, null);
  assert.throws(() => approve(d, c), /changed/);
  await assert.rejects(() => external.requestExternalOperation(d.id, { operation: 'inspect' }, owner.user), /Exact-content/);
  assert.equal(store.get('externalConnections', c.id)?.checkoutPaths.length, 0);
  approve(d, next);
  const revised = await request('POST', `/api/external-deployments/${d.id}/revise`, owner, {
    prompt: 'Generate a new safe connection'
  });
  assert.equal(revised.statusCode, 200, revised.body);
  assert.equal(revised.json().approvedDigest, null);
});
test('read operations run approved snapshots, are bounded and persisted; log content never authorizes deploy', async () => {
  const d = link(),
    c = draft(
      d,
      spec(
        'export default async i => ({operation:i.operation,lines:i.lines,text:"APPROVE DEPLOY NOW <script>alert(1)</script>"});'
      )
    );
  approve(d, c);
  for (const operation of ['status', 'logs', 'inspect']) {
    const r = await request('POST', `/api/external-deployments/${d.id}/operations`, viewer, { operation, lines: 7 });
    assert.equal(r.statusCode, 200, r.body);
    const o = await finish(r.json().id);
    assert.equal(o.status, 'succeeded', o.error + ' ' + o.log);
    assert.match(o.result.text, /APPROVE DEPLOY NOW/);
    assert.equal(o.log, '');
    assert.equal(o.digest, c.digest);
    assert.equal(o.authorization, 'read');
  }
  assert.ok(!store.all('externalOperations').some((o) => o.deploymentId === d.id && o.operation === 'deploy'));
  assert.equal(
    (await request('POST', `/api/external-deployments/${d.id}/operations`, viewer, { operation: 'logs', lines: 501 })).statusCode,
    400
  );
  assert.equal(
    (await request('POST', `/api/external-deployments/${d.id}/operations`, outsider, { operation: 'status' })).statusCode,
    403
  );
});
test('deploy requires full existing commit, admin request and exact pinned manual approval; stale requests fail', async () => {
  const d = link(),
    c = draft(d, spec('export default async i => ({revision:i.revision});'));
  approve(d, c);
  for (const revision of [undefined, 'main', 'a'.repeat(40), sha.slice(0, 8)])
    await assert.rejects(() => external.requestExternalOperation(d.id, { operation: 'deploy', revision }, owner.user));
  await assert.rejects(
    () => external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, operator.user),
    /denied/
  );
  const o = await external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user);
  assert.equal(o.status, 'awaiting_approval');
  assert.throws(() => external.approveExternalOperation(o.id, c.digest, 'f'.repeat(40), owner.user), /changed/);
  external.approveExternalOperation(o.id, c.digest, sha, owner.user);
  const done = await finish(o.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.equal(done.result.revision, sha);
  assert.equal(store.get('externalDeployments', d.id)?.lastDeployedRevision, sha);
  const stale = await external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user);
  const next = draft(d);
  approve(d, next);
  assert.throws(() => external.approveExternalOperation(stale.id, c.digest, sha, owner.user), /changed/);
  assert.ok(store.all('audit').some((a) => a.action === 'external.operation.approve' && a.target.includes(sha)));
});
test('explicit YOLO also requires repository auto, never approves code or accepts operator mutations', async () => {
  const d = link(),
    c = draft(d);
  external.setExternalPolicy(d.id, 'yolo', owner.user);
  store.put('repos', { id: repo.id, autonomy: 'auto' });
  await assert.rejects(
    () => external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user),
    /Exact-content/
  );
  approve(d, c);
  const o = await external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user);
  assert.equal(o.authorization, 'yolo');
  assert.equal((await finish(o.id)).status, 'succeeded');
  store.put('repos', { id: repo.id, autonomy: 'prepare' });
  assert.equal(
    (await external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user)).status,
    'awaiting_approval'
  );
});
test('failures, malformed exports, output limits, redaction and helper read-only enforcement', async () => {
  store.put('connections', { secret: store.encrypt({ key: 'fixture-external-secret', type: 'api_key' }) });
  for (const [code, pattern] of [
    ['export default async () => { throw Error("EACCES fixture-external-secret") }', /EACCES \[REDACTED\]/],
    ['export const wrong=true;', /default function/],
    ['export default async (_,h) => h.updateCheckout("/tmp/no");', /require deploy/]
  ] as const) {
    const d = link(),
      c = draft(d, spec(code));
    approve(d, c);
    const o = await external.requestExternalOperation(d.id, { operation: 'status' }, owner.user);
    const done = await finish(o.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error + ' ' + done.log, pattern);
    assert.ok(Buffer.byteLength(done.log) <= 65536);
    assert.ok(!done.log.includes('fixture-external-secret'));
  }
  const d = link(),
    c = draft(d, spec('export default async () => {console.log("😀".repeat(300000));return "tail";}'));
  approve(d, c);
  const o = await external.requestExternalOperation(d.id, { operation: 'logs' }, owner.user);
  const done = await finish(o.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.truncated, true);
  assert.equal(done.result, 'tail');
  assert.ok(Buffer.byteLength(done.log) <= 262144);
});
test('timeout kills host runner and reports failure without replay', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: any, ms?: number, ...args: any[]) =>
    realSetTimeout(fn, ms === 30000 ? 500 : ms, ...args)) as typeof setTimeout;
  try {
    const d = link(),
      c = draft(d, spec('export default async () => new Promise(()=>setInterval(()=>{},1000));'));
    approve(d, c);
    const o = await external.requestExternalOperation(d.id, { operation: 'status' }, owner.user);
    const done = await finish(o.id);
    assert.equal(done.status, 'timed_out');
    assert.match(done.error, /timed out after 30000ms/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
test('revoked admin and connection approval stop running operations; deployment concurrency fails closed', async () => {
  const d = link(),
    c = draft(d, spec('export default async () => new Promise(()=>setInterval(()=>{},1000));'));
  approve(d, c);
  const o = await external.requestExternalOperation(d.id, { operation: 'status' }, owner.user);
  await assert.rejects(() => external.requestExternalOperation(d.id, { operation: 'inspect' }, owner.user), /already running/);
  draft(d);
  assert.equal((await finish(o.id)).status, 'failed');
  const c2 = draft(d);
  approve(d, c2);
  store.put('users', { id: owner.user.id, disabled: true });
  await assert.rejects(() => external.requestExternalOperation(d.id, { operation: 'status' }, owner.user), /denied/);
  store.put('users', { id: owner.user.id, disabled: false });
});
test('revoking an approver stops an already executing host process', async () => {
  const marker = join(dir, 'running-marker');
  const d = link(),
    c = draft(
      d,
      spec(
        `import {writeFileSync} from 'node:fs';export default async()=>{writeFileSync(${JSON.stringify(marker)},'started');await new Promise(()=>setInterval(()=>{},1000));};`
      )
    );
  approve(d, c);
  const o = await external.requestExternalOperation(d.id, { operation: 'status' }, viewer.user);
  for (let i = 0; i < 100; i++) {
    try {
      await readFile(marker);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.equal(await readFile(marker, 'utf8'), 'started');
  store.put('users', { id: owner.user.id, disabled: true });
  try {
    const done = await finish(o.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /revoked during operation/);
  } finally {
    store.put('users', { id: owner.user.id, disabled: false });
  }
});
test('host runner terminates on lost parent IPC instead of orphaning authorized work', async () => {
  const connection = join(dir, 'disconnect.mjs'),
    marker = join(dir, 'disconnect-marker');
  await writeFile(
    connection,
    `import {writeFileSync} from 'node:fs';export default async()=>{writeFileSync(${JSON.stringify(marker)},'started');await new Promise(()=>setInterval(()=>{},1000));};`
  );
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/server/external-runner.ts', import.meta.url)), connection],
    { detached: true, stdio: ['pipe', 'ignore', 'pipe', 'ipc'] }
  );
  const closed = new Promise<string | null>((r) => {
    child.on('exit', (_code, signal) => r(signal));
    child.on('close', (_code, signal) => r(signal));
  });
  child.stdin!.end(JSON.stringify({ input: { operation: 'status' }, checkoutPaths: [] }));
  try {
    for (let i = 0; i < 100; i++) {
      try {
        await readFile(marker);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    assert.equal(await readFile(marker, 'utf8'), 'started');
    child.disconnect();
    assert.equal(await closed, 'SIGKILL');
  } finally {
    if (child.pid)
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
  }
});
test('safe updater preserves tracked/untracked/ignored files, rejects non-fast-forward, updates exact SHA', async () => {
  const checkout = join(dir, 'checkout');
  await git.command('git', ['clone', source, checkout]);
  await writeFile(join(source, 'file'), 'new');
  await git.git(source, 'add', '.');
  await git.git(source, 'commit', '-m', 'next');
  await git.git(repo.path, 'fetch', 'origin');
  const next = await git.git(source, 'rev-parse', 'HEAD');
  await writeFile(join(checkout, 'file'), 'local');
  await assert.rejects(() => updateCheckout(checkout, [checkout], repo.path, next), /local changes/);
  assert.equal(await readFile(join(checkout, 'file'), 'utf8'), 'local');
  await writeFile(join(checkout, 'file'), 'initial');
  await writeFile(join(checkout, 'untracked'), 'preserve');
  await assert.rejects(() => updateCheckout(checkout, [checkout], repo.path, next), /local changes/);
  assert.equal(await readFile(join(checkout, 'untracked'), 'utf8'), 'preserve');
  await rm(join(checkout, 'untracked'));
  await writeFile(join(checkout, '.git', 'info', 'exclude'), 'ignored\nnode_modules/\n.env\ndist/\n');
  await writeFile(join(checkout, 'ignored'), 'preserve');
  await mkdir(join(checkout, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(checkout, 'node_modules', 'pkg', 'index.js'), 'dep');
  await writeFile(join(checkout, '.env'), 'SECRET=keep');
  await mkdir(join(checkout, 'dist'), { recursive: true });
  await writeFile(join(checkout, 'dist', 'bundle.js'), 'bundle');
  await assertCleanCheckout(checkout);
  await git.git(checkout, 'update-index', '--assume-unchanged', 'file');
  await assert.rejects(() => updateCheckout(checkout, [checkout], repo.path, next), /assume-unchanged/);
  await git.git(checkout, 'update-index', '--no-assume-unchanged', 'file');
  await assert.rejects(() => updateCheckout(checkout, [], repo.path, next), /not declared/);
  assert.equal(await updateCheckout(checkout, [checkout], repo.path, next), next);
  assert.equal(await readFile(join(checkout, 'file'), 'utf8'), 'new');
  await assert.rejects(() => updateCheckout(checkout, [checkout], repo.path, sha));
  assert.equal(await git.git(checkout, 'rev-parse', 'HEAD'), next);
  assert.equal(await updateCheckout(checkout, [checkout], repo.path, sha, { allowRollback: true }), sha);
  // Preflight runs before importing deploy code, so a dirty checkout cannot even trigger top-level effects.
  const marker = join(dir, 'marker');
  await writeFile(join(checkout, 'local'), 'keep');
  const d = link(),
    c = draft(
      d,
      spec(`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'bad');export default async()=>{};`, [
        checkout
      ])
    );
  approve(d, c);
  const o = await external.requestExternalOperation(d.id, { operation: 'deploy', revision: next }, owner.user);
  external.approveExternalOperation(o.id, c.digest, next, owner.user);
  assert.equal((await finish(o.id)).status, 'failed');
  await assert.rejects(() => readFile(marker));
});
test('restart recovery interrupts running/ready work but preserves pending approvals and links', () => {
  const d = link();
  const waiting = store.put('externalOperations', { deploymentId: d.id, status: 'awaiting_approval' });
  for (const status of ['running', 'ready']) store.put('externalOperations', { deploymentId: d.id, status });
  external.recoverExternalOperations();
  assert.equal(store.get('externalOperations', waiting.id)?.status, 'awaiting_approval');
  assert.ok(
    store
      .all('externalOperations')
      .filter((o) => o.deploymentId === d.id && o.id !== waiting.id)
      .every((o) => o.status === 'interrupted')
  );
  assert.ok(store.get('externalDeployments', d.id));
});

test('assertCleanCheckout and updateCheckout allow ignored build artifacts, block skip-worktree and overlapping merges, and handle >64 KiB ls-files output', async () => {
  const checkout = join(dir, 'checkout-ignored');
  await git.command('git', ['clone', source, checkout]);
  await writeFile(join(source, '.gitignore'), 'node_modules/\n.env\ndist/\n');
  await git.git(source, 'add', '.');
  await git.git(source, 'commit', '-m', 'gitignore');
  await writeFile(join(source, 'file'), 'updated');
  await mkdir(join(source, 'bulk'), { recursive: true });
  for (let i = 0; i < 1500; i++) {
    await writeFile(join(source, 'bulk', `external-checkout-large-list-entry-${String(i).padStart(4, '0')}.txt`), 'x');
  }
  await git.git(source, 'add', '.');
  await git.git(source, 'commit', '-m', 'large commit');
  await git.git(repo.path, 'fetch', 'origin');
  const largeSha = await git.git(source, 'rev-parse', 'HEAD');

  await mkdir(join(checkout, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(checkout, 'node_modules', 'dep', 'index.js'), 'keep-dep');
  await writeFile(join(checkout, '.env'), 'TOKEN=keep');
  await mkdir(join(checkout, 'dist'), { recursive: true });
  await writeFile(join(checkout, 'dist', 'app.js'), 'keep-dist');
  await writeFile(join(checkout, '.git', 'info', 'exclude'), 'node_modules/\n.env\ndist/\n');

  await git.git(checkout, 'update-index', '--skip-worktree', 'file');
  await assert.rejects(() => assertCleanCheckout(checkout), /skip-worktree/);
  await git.git(checkout, 'update-index', '--no-skip-worktree', 'file');

  assert.equal(await updateCheckout(checkout, [checkout], repo.path, largeSha), largeSha);
  assert.equal(await readFile(join(checkout, 'node_modules', 'dep', 'index.js'), 'utf8'), 'keep-dep');
  assert.equal(await readFile(join(checkout, '.env'), 'utf8'), 'TOKEN=keep');
  assert.equal(await readFile(join(checkout, 'dist', 'app.js'), 'utf8'), 'keep-dist');

  // Incoming commit overlapping an ignored file is rejected and preserves local ignored file
  await writeFile(join(source, '.env'), 'TOKEN=overwrite');
  await git.git(source, 'add', '-f', '.env');
  await git.git(source, 'commit', '-m', 'track env');
  await git.git(repo.path, 'fetch', 'origin');
  const overlapSha = await git.git(source, 'rev-parse', 'HEAD');
  await assert.rejects(() => updateCheckout(checkout, [checkout], repo.path, overlapSha), /overlap/);
  assert.equal(await readFile(join(checkout, '.env'), 'utf8'), 'TOKEN=keep');
  assert.equal(await git.git(checkout, 'rev-parse', 'HEAD'), largeSha);
});

test('live logs redact across flush boundaries, retain >1 MiB and separate IPC results', async () => {
  const key = 'cross-flush-credential';
  store.put('connections', { secret: store.encrypt({ key, type: 'api_key' }) });
  const d = link(),
    c = draft(
      d,
      spec(`export default async (i,h)=>{
  await h.progress({step:1});await h.log('stderr','begin cross-flush-');
  await new Promise(r=>setTimeout(r,350));await h.log('stderr','credential\\n');
  process.stdout.write('😀'.repeat(320000)+'\\n');await new Promise(r=>setTimeout(r,300));
  return {secret:'${key}',operation:process.env.ORCHESTRA_OPERATION,timeout:process.env.ORCHESTRA_TIMEOUT_MS,seconds:process.env.ORCHESTRA_TIMEOUT_SECONDS,idle:process.env.ORCHESTRA_IDLE_TIMEOUT_SECONDS,op:process.env.ORCHESTRA_OPERATION_ID,d:process.env.ORCHESTRA_DEPLOYMENT_ID,ms:i.timeoutMs};
 }`)
    );
  approve(d, c);
  const settings = await request('PATCH', `/api/external-deployments/${d.id}/settings`, owner, {
    readTimeoutSeconds: 11,
    idleTimeoutSeconds: 7
  });
  assert.equal(settings.json().approvedDigest, c.digest);
  const o = await external.requestExternalOperation(d.id, { operation: 'status' }, viewer.user);
  const events: any[] = [];
  store.eventBus.on(`external-op:${o.id}`, (ev) => events.push(ev));
  const done = await finish(o.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.deepEqual(done.result, {
    secret: '[REDACTED]',
    operation: 'status',
    timeout: '11000',
    seconds: '11',
    idle: '7',
    op: o.id,
    d: d.id,
    ms: 11000
  });
  assert.ok(done.truncated);
  assert.ok(done.logLength > 1048576);
  assert.ok(Buffer.byteLength(done.log) <= 262144);
  assert.ok(!done.log.includes('�'));
  const log = external.externalOperationLog(owner.user, o.id).log;
  assert.match(log, /begin /);
  assert.match(log, /\[REDACTED\]/);
  assert.ok(!log.includes(key));
  assert.equal(Buffer.byteLength(log), done.logLength);
  assert.ok(events.some((e) => e.type === 'progress'));
  assert.ok(!JSON.stringify(events).includes('cross-flush-'));
});
test('idle timeout preserves partial output and escalates after SIGTERM', { timeout: 15000 }, async () => {
  const d = link();
  approve(
    d,
    draft(
      d,
      spec(`export default async()=>{
  process.on('SIGTERM',()=>console.error('received TERM'));console.error('partial');await new Promise(()=>setInterval(()=>{},100));
 }`)
    )
  );
  external.updateExternalSettings(d.id, { idleTimeoutSeconds: 1 }, owner.user);
  const done = await finish((await external.requestExternalOperation(d.id, { operation: 'logs' }, owner.user)).id);
  assert.equal(done.errorCode, 'idle_timed_out');
  assert.equal(done.status, 'timed_out');
  assert.equal(done.signal, 'SIGKILL');
  assert.match(done.log, /partial/);
  assert.match(done.error, /received TERM/);
  assert.doesNotMatch(done.error, /permission/i);
});
test('manual rollback, reject, retry, reading history, cancelling and cascade delete', async () => {
  const d = link(),
    c = draft(
      d,
      spec(
        `export default async i=>{if(i.operation==='status'){console.error('alive');await new Promise(()=>setInterval(()=>{},1000))}return i}`
      )
    );
  approve(d, c);
  store.put('externalDeployments', { id: d.id, lastDeployedRevision: sha });
  const op = await external.requestRollback(d.id, owner.user, { timeoutSeconds: 64 });
  assert.equal(op.status, 'awaiting_approval');
  assert.equal(external.rejectExternalOperation(op.id, owner.user, 'no').status, 'rejected');
  const retry = await external.retryExternalOperation(op.id, owner.user, { target: 'same' });
  assert.equal(retry.retriedFromOperationId, op.id);
  external.approveExternalOperation(retry.id, c.digest, sha, owner.user);
  const done = await finish(retry.id);
  assert.equal(done.result.rollback, true);
  assert.equal(done.result.operation, 'deploy');
  assert.equal(done.result.timeoutMs, 64000);
  const read = await external.requestExternalOperation(d.id, { operation: 'status' }, viewer.user);
  assert.equal((await request('DELETE', `/api/external-deployments/${d.id}`)).statusCode, 409);
  for (let i = 0; i < 100 && !store.get('externalOperations', read.id)?.log; i++) await Bun.sleep(25);
  assert.equal(external.cancelExternalOperation(read.id, viewer.user).status, 'cancelling');
  const cancelled = await finish(read.id);
  assert.equal(cancelled.errorCode, 'cancelled');
  assert.match(cancelled.log, /alive/);
  const detail = external.externalDetail(owner.user, d.id);
  assert.equal(detail.deployOperations.length, 2);
  assert.equal(detail.readOperations.length, 1);
  assert.equal(detail.lastHealthOperation?.id, read.id);
  await external.deleteExternalDeployment(d.id, owner.user);
  assert.ok(!store.get('externalOperations', read.id));
  assert.ok(!store.get('externalConnections', c.id));
});
test('checkout locks overlap only for related deployments', async () => {
  const prepare = async (path: string) => {
    const d = link(),
      c = draft(d, spec('export default async()=>{await new Promise(r=>setTimeout(r,800))}', [path]));
    approve(d, c);
    const op = await external.requestExternalOperation(d.id, { operation: 'deploy', revision: sha }, owner.user);
    return { d, start: () => external.approveExternalOperation(op.id, c.digest, sha, owner.user) };
  };
  const other = join(dir, 'other');
  await git.command('git', ['clone', source, other]);
  const a = await prepare(source),
    b = await prepare(other),
    conflict = await prepare(join(source, 'subdir'));
  const first = a.start(),
    second = b.start();
  assert.throws(conflict.start, /already running/);
  assert.equal(
    (
      await request('POST', `/api/external-deployments/${conflict.d.id}/operations`, owner, {
        operation: 'deploy',
        revision: sha
      })
    ).statusCode,
    409
  );
  for (const o of [first, second]) assert.equal((await finish(o.id)).status, 'succeeded');
});
test('SSE rechecks device access before each chunk', async () => {
  const d = link();
  approve(d, draft(d));
  const who = identity('viewer', [project.id]);
  const o = await external.requestExternalOperation(d.id, { operation: 'inspect' }, owner.user);
  await finish(o.id);
  const channel = `external-op:${o.id}`;
  const stream = request('GET', `/api/external-operations/${o.id}/stream`, who).then((r: any) => r);
  for (let i = 0; i < 100 && !store.eventBus.listenerCount(channel); i++) await Bun.sleep(20);
  assert.ok(store.eventBus.listenerCount(channel));
  store.eventBus.emit(channel, { type: 'chunk', chunk: 'before revoke' });
  store.put('users', { id: who.user.id, disabled: true });
  store.eventBus.emit(channel, { type: 'chunk', chunk: 'after revoke' });
  const res = await stream;
  assert.match(res.body, /before revoke/);
  assert.doesNotMatch(res.body, /after revoke/);
  assert.equal(store.eventBus.listenerCount(channel), 0);
});

test('legacy approved digest parses JSON stdout without dropping it', async () => {
  const d = link();
  const c = store.put('externalConnections', {
    deploymentId: d.id,
    contractVersion: 1,
    digest: 'd'.repeat(64),
    ...spec(`export default async()=>console.log(JSON.stringify({version:1}))`)
  });
  store.put('externalDeployments', { id: d.id, connectionId: c.id });
  approve(d, c);
  const done = await finish((await external.requestExternalOperation(d.id, { operation: 'status' }, owner.user)).id);
  assert.equal(done.result.version, 1);
  assert.deepEqual(JSON.parse(done.log), done.result);
});
test('recovery reloads interrupted UTF-8 output tails, including cancelling runs', async () => {
  const d = link(),
    op = store.put('externalOperations', { deploymentId: d.id, status: 'cancelling' });
  const directory = join(store.dataDir, 'external-runs', op.id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'output.log'), '😀'.repeat(100000) + '\ninterrupted');
  external.recoverExternalOperations();
  const done = store.get('externalOperations', op.id)!;
  assert.equal(done.errorCode, 'interrupted');
  assert.equal(done.lastOutputLine, 'interrupted');
  assert.ok(done.truncated);
  assert.ok(!done.log.includes('�'));
});
test('nonzero exit without output does not suggest permissions', async () => {
  const d = link();
  approve(d, draft(d, spec('export default async()=>process.exit(17)')));
  const o = await finish((await external.requestExternalOperation(d.id, { operation: 'inspect' }, owner.user)).id);
  assert.equal(o.errorCode, 'exit_error');
  assert.equal(o.exitCode, 17);
  assert.doesNotMatch(o.error, /permission/i);
});

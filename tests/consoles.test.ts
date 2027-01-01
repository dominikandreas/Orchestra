import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { initGitSourceRepo } from './helpers/git-fixture.js';

const { root: dir } = await createTempRoot('relay-consoles-test-');
const origPath = process.env.PATH || '';

const binDir = join(dir, 'bin');
const dockerLog = join(dir, 'docker.log');
const dockerStateDir = join(dir, 'docker-state');
await mkdir(binDir, { recursive: true });
await mkdir(dockerStateDir, { recursive: true });

// Mock docker script supporting inspect (with .Image), port, image inspect, run, and rm.
const mockDockerScript = `#!/bin/sh
printf '%s\\n' "$*" >> '${dockerLog}'
cmd="$1"
shift
case "$cmd" in
  run)
    cname=""
    port=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name) cname="$2"; shift 2 ;;
        -p) port="$2"; shift 2 ;;
        --label|--cap-drop|--security-opt|--pids-limit|--memory|--cpus|--user|--mount|--tmpfs|--workdir|--env|--network)
          shift 2 ;;
        --init|-d) shift ;;
        *)
          case "$1" in
            --*) shift ;;
            *) break ;;
          esac
          ;;
      esac
    done
    img="$1"
    if [ "$img" = "slow/sleep:1" ]; then
      sleep 0.35
    fi
    if [ "$cname" = "fail-run" ]; then
      printf 'simulated docker run failure\\n' >&2
      exit 1
    fi
    if [ -n "$cname" ]; then
      printf '%s\\n' "$img" > "${dockerStateDir}/$cname.img"
      printf '%s\\n' "$port" > "${dockerStateDir}/$cname.port"
    fi
    exit 0
    ;;
  inspect)
    cname=""
    for arg in "$@"; do cname="$arg"; done
    if [ "$cname" = "fail-port" ] || [ -f "${dockerStateDir}/$cname.img" ]; then
      img="sha256:mockimgdigest001"
      if [ -f "${dockerStateDir}/$cname.img" ]; then
        raw=$(cat "${dockerStateDir}/$cname.img")
        case "$raw" in
          sha256:*) img="$raw" ;;
          *) img="sha256:resolved-$(printf '%s' "$raw" | tr '/:' '__')" ;;
        esac
      fi
      printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"HostConfig":{"Tmpfs":{}},"Pid":0,"Running":true,"Id":"cid-%s","Image":"%s"}' "$cname" "$img"
      exit 0
    fi
    printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"HostConfig":{"Tmpfs":{}},"Pid":0,"Running":true,"Id":"cid-default","Image":"sha256:mockdefault"}'
    exit 0
    ;;
  exec)
    case "$*" in *observer_failure*) printf 'tests/bad.test.ts:\n(fail) broken [1.50ms]\n'; exit 1 ;; esac
    exit 0
    ;;
  port)
    cname="$1"
    if [ "$cname" = "fail-port" ]; then
      printf 'invalid-port-output\\n'
      exit 0
    fi
    printf '127.0.0.1:49201\\n'
    exit 0
    ;;
  image)
    if [ "$1" = "inspect" ]; then
      target="$4"
      if [ "$target" = "sha256:verified-job-digest" ]; then
        printf 'sha256:verified-job-digest\\n'
        exit 0
      fi
      exit 1
    fi
    exit 0
    ;;
  rm)
    cname="$2"
    rm -f "${dockerStateDir}/$cname.img" "${dockerStateDir}/$cname.port"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;
await writeFile(join(binDir, 'docker'), mockDockerScript, { mode: 0o755 });
await chmod(join(binDir, 'docker'), 0o755);
process.env.PATH = `${binDir}:${origPath}`;

const store = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const docker = await import('../src/server/docker.js');
const consolesMod = await import('../src/server/consoles.js');
const { createApp } = await import('../src/server/app.js');
const { recoverStartupState } = await import('../src/server/startup.js');
const { runMaintenance } = await import('../src/server/maintenance.js');
const { deleteChangeCascade, deleteProjectCascade, deleteRepoCascade } = await import('../src/server/cleanup.js');
const { enqueue, runJob } = await import('../src/server/jobs.js');
const { startOpenAISseMock } = await import('./helpers/openai-sse-mock.js');
const { defaultSandboxImage } = await import('../src/server/sandbox-image.js');
const { isChangeVisibleToUser } = await import('../src/server/protocol.js');

let app: any;
let owner: any;
let ownerToken: string;
let operatorA: any;
let operatorAToken: string;
let operatorB: any;
let operatorBToken: string;
let viewerA: any;
let viewerAToken: string;
let projectA: any;
let projectB: any;
let repoA: any;
let repoB: any;
let sourceA: string;

async function api(method: string, url: string, token: string, payload?: any) {
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload !== undefined ? { payload } : {})
  });
}

beforeAll(async () => {
  app = await createApp();
  await app.listen({ host: '127.0.0.1', port: 0 });

  const invOwner = store.issueInvite(undefined, 'owner');
  const rOwner = store.redeemInvite(invOwner.token, 'Owner');
  owner = rOwner.user;
  ownerToken = rOwner.token;

  projectA = store.put('projects', { name: 'Project A' });
  projectB = store.put('projects', { name: 'Project B' });

  const invOpA = store.issueInvite(undefined, 'operator', [projectA.id]);
  const rOpA = store.redeemInvite(invOpA.token, 'Operator A');
  operatorA = rOpA.user;
  operatorAToken = rOpA.token;

  const invOpB = store.issueInvite(undefined, 'operator', [projectB.id]);
  const rOpB = store.redeemInvite(invOpB.token, 'Operator B');
  operatorB = rOpB.user;
  operatorBToken = rOpB.token;

  const invViewerA = store.issueInvite(undefined, 'viewer', [projectA.id]);
  const rViewerA = store.redeemInvite(invViewerA.token, 'Viewer A');
  viewerA = rViewerA.user;
  viewerAToken = rViewerA.token;

  sourceA = join(dir, 'src-a');
  await initGitSourceRepo(sourceA, {
    userName: 'Dev',
    userEmail: 'dev@example.com',
    files: { 'README.md': '# Hello\n', 'src/index.ts': 'export const a = 1;\n' },
    commitMessage: 'init'
  });
  await git.git(sourceA, 'checkout', '-b', 'feature-branch');
  await writeFile(join(sourceA, 'src/index.ts'), 'export const a = 2;\n');
  await git.git(sourceA, 'add', '.');
  await git.git(sourceA, 'commit', '-m', 'feature commit');
  await git.git(sourceA, 'checkout', 'main');

  repoA = await git.importRepository(sourceA, 'repo-a', projectA.id);
  repoA = store.put('repos', { id: repoA.id, port: 4100, image: 'custom/node:20' });

  const sourceB = join(dir, 'src-b');
  await initGitSourceRepo(sourceB, {
    userName: 'Dev',
    userEmail: 'dev@example.com',
    files: { 'app.txt': 'b\n' },
    commitMessage: 'init b'
  });
  repoB = await git.importRepository(sourceB, 'repo-b', projectB.id);
});

afterAll(async () => {
  process.env.PATH = origPath;
  await app.close();
  await cleanupTempRoot(dir, store.db);
});

test('startSandbox supports publishPort, networkMode, extraLabels, imageId capture and fails closed on bad port/options', async () => {
  const wt = await git.createWorktree(repoA, 'sb-opts-wt', 'main', undefined, { detached: true });
  try {
    await assert.rejects(
      docker.startSandbox('bad-port-0', wt, 'oven/bun:1.4.5-debian', false, { publishPort: 0 }),
      /Invalid publishPort/
    );
    await assert.rejects(
      docker.startSandbox('bad-port-high', wt, 'oven/bun:1.4.5-debian', false, { publishPort: 70000 }),
      /Invalid publishPort/
    );
    await assert.rejects(
      docker.startSandbox('bad-net', wt, 'oven/bun:1.4.5-debian', false, { networkMode: 'host' as any }),
      /Invalid sandbox networkMode/
    );
    await assert.rejects(
      docker.startSandbox('bad-none-port', wt, 'oven/bun:1.4.5-debian', false, { networkMode: 'none', publishPort: 5173 }),
      /networkMode is none/
    );
    await assert.rejects(
      docker.startSandbox('bad-label-key', wt, 'oven/bun:1.4.5-debian', false, { extraLabels: { 'relay.managed': 'false' } }),
      /Invalid container label key/
    );
    await assert.rejects(
      docker.startSandbox('bad-label-val', wt, 'oven/bun:1.4.5-debian', false, { extraLabels: { 'relay.x': 'a\nb' } }),
      /Invalid container label value/
    );

    const logBefore = await readFile(dockerLog, 'utf8').catch(() => '');

    await assert.rejects(
      docker.startSandbox('fail-port', wt, 'oven/bun:1.4.5-debian', false, { publishPort: 5173 }),
      /Unable to resolve published port/
    );
    const resBridge = await docker.startSandbox('sb-bridge', wt, 'oven/bun:1.4.5-debian', false, {
      cacheKey: 'repo-a',
      publishPort: 5173,
      networkMode: 'bridge',
      extraLabels: { 'relay.console': 'abc-123' }
    });
    assert.equal(resBridge.publishedPort, 49201);
    assert.ok(resBridge.imageId?.startsWith('sha256:'));

    const resNone = await docker.startSandbox('sb-none', wt, 'oven/bun:1.4.5-debian', false, {
      cacheKey: 'repo-a',
      networkMode: 'none'
    });
    assert.equal(resNone.publishedPort, undefined);

    const logAfter = (await readFile(dockerLog, 'utf8')).slice(logBefore.length);
    const runLines = logAfter.trim().split('\n').filter((l) => l.startsWith('run '));
    const bridgeRun = runLines.find((l) => l.includes('--name sb-bridge'))!;
    assert.ok(bridgeRun.includes('-p 127.0.0.1::5173'));
    assert.ok(bridgeRun.includes('--label relay.console=abc-123'));
    assert.ok(!bridgeRun.includes('--network=none'));

    const noneRun = runLines.find((l) => l.includes('--name sb-none'))!;
    assert.ok(noneRun.includes('--network=none'));
    assert.ok(!noneRun.includes('-p 127.0.0.1::'));

    const failPortRm = logAfter.trim().split('\n').some((l) => l === 'rm -f fail-port');
    assert.ok(failPortRm, 'port resolution failure must stopSandbox');
  } finally {
    await git.git(repoA.path, 'worktree', 'remove', '--force', wt).catch(() => {});
  }
});

test('worker and runTests persist sandbox image and imageId on job records', async () => {
  const { runTests } = await import('../src/server/jobs.js');
  const noImgRepo = store.put('repos', {
    name: 'no-img-repo',
    projectId: projectA.id,
    path: repoA.path,
    base: 'main',
    testCommand: 'echo ok'
  });
  const wt = await git.createWorktree(noImgRepo, 'test-img-job-wt', 'main', undefined, { detached: true });
  const j = store.put('jobs', {
    repoId: noImgRepo.id,
    projectId: projectA.id,
    authorId: operatorA.id,
    kind: 'test',
    title: 'Test image persistence',
    status: 'running',
    path: wt,
    sourceSha: await git.revision(noImgRepo, 'main'),
    targetSha: await git.revision(noImgRepo, 'main')
  });
  try {
    const status = await runTests(j, noImgRepo);
    assert.equal(status, 'passed');
    const updatedJob = store.get('jobs', j.id)!;
    assert.ok(updatedJob.image, 'job.image should be persisted');
    assert.ok(updatedJob.imageId?.startsWith('sha256:'), 'job.imageId should be persisted');
    assert.equal(await runTests(j, {...noImgRepo,testCommand:'observer_failure'}),'failed');
    assert.equal(await runTests(j, {...noImgRepo,testCommand:''}),'not_run');
    await assert.rejects(runTests({...j,changeId:'bad',targetSha:'invalid-sha'},noImgRepo));
    const checks=store.all('checks').filter(c=>c.jobId===j.id);
    assert.deepEqual(checks.map(c=>c.status).sort(),['failed','failed','not_run','passed']);
    assert.ok(checks.some(c=>c.testSummary.failedTests[0]?.name==='broken'));
    for (const c of checks) {
      assert.equal(c.durationMs, Date.parse(c.finishedAt)-Date.parse(c.startedAt));
      assert.ok(c.durationMs>=0);
    }
  } finally {
    await git.git(noImgRepo.path, 'worktree', 'remove', '--force', wt).catch(() => {});
    store.del('jobs', j.id);
    store.del('repos', noImgRepo.id);
  }
});

test('consoles enforce strict canOperate isolation across routes, /api/state, and protocol stream visibility', async () => {
  const createRes = await api('POST', '/api/consoles', operatorAToken, {
    repoId: repoA.id,
    customName: 'OpA Console'
  });
  assert.equal(createRes.statusCode, 200, createRes.body);
  const conA = createRes.json().console;
  assert.equal(conA.status, 'running');
  assert.equal(conA.port, 49201);
  assert.equal(conA.publishPort, 4100);
  assert.equal(conA.networkMode, 'bridge');
  assert.equal(conA.image, 'custom/node:20');
  assert.equal(store.get('deployments', conA.id), undefined, 'console must never be stored in deployments');

  try {
    // Viewers receive 403 on EVERY console route, including GET /api/consoles without ?projectId
    const viewerRoutes: Array<[string, string, any?]> = [
      ['GET', '/api/consoles'],
      ['GET', `/api/consoles?projectId=${projectA.id}`],
      ['GET', `/api/consoles/${conA.id}`],
      ['POST', '/api/consoles', { repoId: repoA.id }],
      ['PATCH', `/api/consoles/${conA.id}`, { customName: 'Hacked' }],
      ['POST', `/api/consoles/${conA.id}/stop`],
      ['POST', `/api/consoles/${conA.id}/restart`],
      ['DELETE', `/api/consoles/${conA.id}`],
      ['POST', '/api/consoles/cleanup', { projectId: projectA.id }],
      ['POST', `/api/consoles/${conA.id}/terminal-ticket`],
      ['POST', `/api/consoles/${conA.id}/preview-link`],
      ['GET', `/api/consoles/${conA.id}/diff`],
      ['GET', `/api/consoles/${conA.id}/files`],
      ['GET', `/api/consoles/${conA.id}/file?path=README.md`],
      ['POST', `/api/consoles/${conA.id}/create-change`, { title: 'Nope' }]
    ];
    for (const [m, u, p] of viewerRoutes) {
      const r = await api(m, u, viewerAToken, p);
      assert.equal(r.statusCode, 403, `viewer must get 403 on ${m} ${u}, got ${r.statusCode}`);
    }

    // Out-of-scope operator (Operator B) cannot see or touch Project A console
    assert.equal((await api('GET', `/api/consoles/${conA.id}`, operatorBToken)).statusCode, 403);
    assert.equal((await api('GET', `/api/consoles?projectId=${projectA.id}`, operatorBToken)).statusCode, 403);
    assert.equal((await api('POST', `/api/consoles/${conA.id}/terminal-ticket`, operatorBToken)).statusCode, 403);
    const listOpB = await api('GET', '/api/consoles', operatorBToken);
    assert.equal(listOpB.statusCode, 200);
    assert.equal(listOpB.json().consoles.length, 0);

    // Cross-repo access via repoB fails 403 for Operator A, succeeds for Owner
    assert.equal((await api('POST', '/api/consoles', operatorAToken, { repoId: repoB.id })).statusCode, 403);
    const adminList = await api('GET', '/api/consoles', ownerToken);
    assert.equal(adminList.statusCode, 200);
    assert.ok(adminList.json().consoles.some((c: any) => c.id === conA.id));

    // Operator A sees console in GET /api/consoles and GET /api/state
    const listOpA = await api('GET', '/api/consoles', operatorAToken);
    assert.equal(listOpA.statusCode, 200);
    assert.ok(listOpA.json().consoles.some((c: any) => c.id === conA.id));

    const stateViewer = (await api('GET', '/api/state', viewerAToken)).json();
    assert.deepEqual(stateViewer.consoles, []);
    const stateOpA = (await api('GET', '/api/state', operatorAToken)).json();
    assert.ok(stateOpA.consoles.some((c: any) => c.id === conA.id));
    const stateOpB = (await api('GET', '/api/state', operatorBToken)).json();
    assert.equal(stateOpB.consoles.length, 0);

    // protocol.ts isChangeVisibleToUser('consoles') enforces canOperate
    assert.equal(isChangeVisibleToUser({ kind: 'consoles', id: conA.id, projectId: projectA.id }, viewerA.id), undefined);
    assert.equal(isChangeVisibleToUser({ kind: 'consoles', id: conA.id, projectId: projectA.id }, operatorB.id), undefined);
    assert.ok(isChangeVisibleToUser({ kind: 'consoles', id: conA.id, projectId: projectA.id }, operatorA.id));
    assert.ok(isChangeVisibleToUser({ kind: 'consoles', id: conA.id, projectId: projectA.id }, owner.id));
    assert.equal(isChangeVisibleToUser({ kind: 'consoles', id: conA.id, projectId: 'deleted-project' }, owner.id), undefined);
  } finally {
    await consolesMod.removeConsole(conA.id);
  }
});

test('console creation supports changeId, jobId (imageId parity + isolated worktree), networkMode=none, and SHA/branch pinning', async () => {
  const mainSha = await git.revision(repoA, 'main');
  const featureSha = await git.revision(repoA, 'feature-branch');
  assert.notEqual(mainSha, featureSha);

  // 1. From changeId -> pinned to change.sourceSha
  const ch = await git.createChange(repoA, 'feature-branch', 'main', 'Feature CR', operatorA.id);
  const cChangeRes = await api('POST', '/api/consoles', operatorAToken, {
    repoId: repoA.id,
    changeId: ch.id,
    networkMode: 'none'
  });
  assert.equal(cChangeRes.statusCode, 200, cChangeRes.body);
  const cChange = cChangeRes.json().console;
  assert.equal(cChange.sha, featureSha);
  assert.equal(cChange.networkMode, 'none');
  assert.equal(cChange.publishPort, null);
  assert.equal(cChange.port, null);
  assert.match(await readFile(join(cChange.path, 'src/index.ts'), 'utf8'), /a = 2/);

  // Explicit publishPort with networkMode=none rejects 400
  const badPortNone = await api('POST', '/api/consoles', operatorAToken, {
    repoId: repoA.id,
    networkMode: 'none',
    publishPort: 3000
  });
  assert.equal(badPortNone.statusCode, 400);

  // Preview link on networkMode=none rejects 400
  const noPortPreview = await api('POST', `/api/consoles/${cChange.id}/preview-link`, operatorAToken);
  assert.equal(noPortPreview.statusCode, 400);

  // 2. From jobId -> uses verified job.imageId, never shares or mutates job.path
  const jobWt = await git.createWorktree(repoA, 'active-job-wt-1', mainSha);
  await writeFile(join(jobWt, 'src/index.ts'), 'export const a = 999;\n');
  const job = store.put('jobs', {
    repoId: repoA.id,
    projectId: projectA.id,
    authorId: operatorA.id,
    kind: 'implement',
    title: 'Active Job',
    status: 'running',
    path: jobWt,
    sourceSha: mainSha,
    image: 'legacy/img:1',
    imageId: 'sha256:verified-job-digest'
  });
  const cJobRes = await api('POST', '/api/consoles', operatorAToken, {
    repoId: repoA.id,
    jobId: job.id,
    publishPort: null
  });
  assert.equal(cJobRes.statusCode, 200, cJobRes.body);
  const cJob = cJobRes.json().console;
  assert.equal(cJob.sha, mainSha);
  assert.equal(cJob.image, 'sha256:verified-job-digest');
  assert.equal(cJob.publishPort, null);
  assert.equal(cJob.port, null);
  assert.notEqual(cJob.path, jobWt);
  assert.match(await readFile(join(jobWt, 'src/index.ts'), 'utf8'), /a = 999/);
  assert.match(await readFile(join(cJob.path, 'src/index.ts'), 'utf8'), /a = 1/);

  // Unverified job.imageId falls back to job.image
  const job2 = store.put('jobs', {
    repoId: repoA.id,
    projectId: projectA.id,
    authorId: operatorA.id,
    kind: 'implement',
    title: 'Fallback Image Job',
    status: 'completed',
    sourceSha: mainSha,
    image: 'fallback/img:2',
    imageId: 'sha256:missing-digest'
  });
  const cJob2Res = await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, jobId: job2.id });
  assert.equal(cJob2Res.statusCode, 200);
  assert.equal(cJob2Res.json().console.image, 'fallback/img:2');

  // Cleanup
  await consolesMod.removeConsole(cChange.id);
  await consolesMod.removeConsole(cJob.id);
  await consolesMod.removeConsole(cJob2Res.json().console.id);
  await git.git(repoA.path, 'worktree', 'remove', '--force', jobWt).catch(() => {});
  store.del('jobs', job.id);
  store.del('jobs', job2.id);
  await deleteChangeCascade(ch);
});

test('console lifecycle: stop preserves worktree, restart preserves edits or recreates missing worktree, 409 on concurrent restart, cleanup & TTL sweeper', async () => {
  const c = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, lifetimeMinutes: 15 })).json().console;
  try {
    // Edit file in console worktree
    await writeFile(join(c.path, 'README.md'), '# Edited in console\n');

    // Patch customName & lifetimeMinutes
    const patchRes = await api('PATCH', `/api/consoles/${c.id}`, operatorAToken, { customName: 'Dev Shell', lifetimeMinutes: 0 });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().customName, 'Dev Shell');
    assert.equal(patchRes.json().lifetimeMinutes, 0);

    // Stop preserves worktree and edits
    const stopRes = await api('POST', `/api/consoles/${c.id}/stop`, operatorAToken);
    assert.equal(stopRes.statusCode, 200);
    assert.equal(stopRes.json().status, 'stopped');
    assert.equal(stopRes.json().port, null);
    assert.equal(existsSync(c.path), true);
    assert.equal(await readFile(join(c.path, 'README.md'), 'utf8'), '# Edited in console\n');

    // Terminal ticket & preview link reject stopped console with 400
    assert.equal((await api('POST', `/api/consoles/${c.id}/terminal-ticket`, operatorAToken)).statusCode, 400);
    assert.equal((await api('POST', `/api/consoles/${c.id}/preview-link`, operatorAToken)).statusCode, 400);

    // Restart preserves existing edits
    const restartRes = await api('POST', `/api/consoles/${c.id}/restart`, operatorAToken);
    assert.equal(restartRes.statusCode, 200);
    assert.equal(restartRes.json().console.status, 'running');
    assert.equal(await readFile(join(c.path, 'README.md'), 'utf8'), '# Edited in console\n');

    // Overlapping restart when status === 'starting' returns 409
    store.put('consoles', { id: c.id, status: 'starting' });
    const conflictRes = await api('POST', `/api/consoles/${c.id}/restart`, operatorAToken);
    assert.equal(conflictRes.statusCode, 409);

    // Restart recreates missing worktree cleanly
    store.put('consoles', { id: c.id, status: 'stopped' });
    await git.git(repoA.path, 'worktree', 'remove', '--force', c.path).catch(() => {});
    await rm(c.path, { recursive: true, force: true });
    assert.equal(existsSync(c.path), false);
    const recreateRes = await api('POST', `/api/consoles/${c.id}/restart`, operatorAToken);
    assert.equal(recreateRes.statusCode, 200);
    assert.equal(existsSync(c.path), true);
    assert.equal(await readFile(join(c.path, 'README.md'), 'utf8'), '# Hello\n');

    // Idle TTL sweeper: infinite lifetime (0) stays running; positive expired lifetime stops
    const infExpired = store.get('consoles', c.id)!;
    assert.equal(infExpired.lifetimeMinutes, 0);
    const cTtl = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id, lifetimeMinutes: 10 })).json().console;
    consolesMod.consoleLastUsedSeenAt.set(c.id, Date.now() - 120 * 60000);
    consolesMod.consoleLastUsedSeenAt.set(cTtl.id, Date.now() - 15 * 60000);
    const swept = await consolesMod.sweepIdleConsoles(Date.now());
    assert.ok(swept.includes(cTtl.id));
    assert.ok(!swept.includes(c.id));
    assert.equal(store.get('consoles', cTtl.id)?.status, 'stopped');
    assert.equal(store.get('consoles', c.id)?.status, 'running');

    // Cleanup removes stopped/failed consoles in project while preserving running console
    const cleanupRes = await api('POST', '/api/consoles/cleanup', operatorAToken, { projectId: projectA.id });
    assert.equal(cleanupRes.statusCode, 200);
    assert.equal(cleanupRes.json().removed >= 1, true);
    assert.equal(store.get('consoles', cTtl.id), undefined);
    assert.ok(store.get('consoles', c.id));
  } finally {
    await consolesMod.removeConsole(c.id);
  }
});

test('console host diff and create-change stage, commit, create relay/console branch, update sha & lastCreatedChangeId, and protect untracked symlinks', async () => {
  const c = (await api('POST', '/api/consoles', operatorAToken, { repoId: repoA.id })).json().console;
  const createdChanges: string[] = [];
  try {
    // Empty diff rejects create-change with 400
    const emptyCreate = await api('POST', `/api/consoles/${c.id}/create-change`, operatorAToken, {});
    assert.equal(emptyCreate.statusCode, 400);

    // Tracked edit + untracked file + node_modules (excluded from staging)
    await writeFile(join(c.path, 'src/index.ts'), 'export const a = 42;\n');
    await writeFile(join(c.path, 'new-feature.txt'), 'hello console\n');
    await mkdir(join(c.path, 'node_modules/pkg'), { recursive: true });
    await writeFile(join(c.path, 'node_modules/pkg/index.js'), 'ignored\n');

    const diffRes = await api('GET', `/api/consoles/${c.id}/diff`, operatorAToken);
    assert.equal(diffRes.statusCode, 200);
    assert.equal(diffRes.json().base, c.sha);
    assert.ok(diffRes.json().diff.includes('export const a = 42;'));
    assert.ok(diffRes.json().untracked.includes('new-feature.txt'));

    const filesRes = await api('GET', `/api/consoles/${c.id}/files`, operatorAToken);
    assert.equal(filesRes.statusCode, 200);
    assert.ok(filesRes.json().files.some((f: any) => f.path === 'src/index.ts'));
    assert.ok(filesRes.json().files.some((f: any) => f.path === 'new-feature.txt'));

    const fileRes = await api('GET', `/api/consoles/${c.id}/file?path=new-feature.txt`, operatorAToken);
    assert.equal(fileRes.statusCode, 200);
    assert.ok(fileRes.json().patch.includes('+hello console'));

    const missingFileRes = await api('GET', `/api/consoles/${c.id}/file?path=does-not-exist.txt`, operatorAToken);
    assert.equal(missingFileRes.statusCode, 400);

    // Symlink containment on untracked file
    const outsideSecret = join(dir, 'outside-secret.txt');
    await writeFile(outsideSecret, 'TOP-SECRET\n');
    await symlink(outsideSecret, join(c.path, 'sym-secret'));
    const symFileRes = await api('GET', `/api/consoles/${c.id}/file?path=sym-secret`, operatorAToken);
    assert.equal(symFileRes.statusCode, 200);
    assert.ok(!symFileRes.json().patch.includes('TOP-SECRET'), 'untracked symlink must not disclose target contents');
    await rm(join(c.path, 'sym-secret'), { force: true });

    // Create change from console
    const createChangeRes = await api('POST', `/api/consoles/${c.id}/create-change`, operatorAToken, {
      title: 'Console Edit 1'
    });
    assert.equal(createChangeRes.statusCode, 200, createChangeRes.body);
    const { change: cr1, console: updated1 } = createChangeRes.json();
    createdChanges.push(cr1.id);
    assert.ok(cr1.source.startsWith('relay/console-'));
    assert.equal(cr1.target, 'main');
    assert.equal(cr1.status, 'open');
    assert.equal(updated1.lastCreatedChangeId, cr1.id);
    assert.equal(updated1.sha, cr1.sourceSha);
    assert.notEqual(updated1.sha, c.sha);
    assert.ok(store.all('audit').some((a) => a.action === 'console.create_change' && a.target === c.id));

    // Verify node_modules was not committed
    const committedFiles = await git.git(repoA.path, 'ls-tree', '-r', '--name-only', cr1.sourceSha);
    assert.ok(committedFiles.includes('new-feature.txt'));
    assert.ok(!committedFiles.includes('node_modules/pkg/index.js'));

    // Subsequent diff is empty against new console.sha
    const diffAfter1 = (await api('GET', `/api/consoles/${c.id}/diff`, operatorAToken)).json();
    assert.equal(diffAfter1.files.length, 0);

    // Stop console, make another edit, create second change (unique branch, advances sha)
    await api('POST', `/api/consoles/${c.id}/stop`, operatorAToken);
    await writeFile(join(c.path, 'second.txt'), 'round 2\n');
    const createChange2Res = await api('POST', `/api/consoles/${c.id}/create-change`, operatorAToken, {
      title: 'Console Edit 2'
    });
    assert.equal(createChange2Res.statusCode, 200);
    const { change: cr2, console: updated2 } = createChange2Res.json();
    createdChanges.push(cr2.id);
    assert.notEqual(cr2.source, cr1.source);
    assert.equal(updated2.lastCreatedChangeId, cr2.id);
    assert.equal(updated2.sha, cr2.sourceSha);

    // deleteChangeCascade nulls lastCreatedChangeId on referencing console
    await deleteChangeCascade(cr2);
    createdChanges.pop();
    assert.equal(store.get('consoles', c.id)?.lastCreatedChangeId, null);
  } finally {
    for (const cid of createdChanges) {
      const ch = store.get('changes', cid);
      if (ch) await deleteChangeCascade(ch).catch(() => {});
    }
    await consolesMod.removeConsole(c.id);
  }
});

test('startup recovery, maintenance pruning & protection, and repo/project deletion cascades handle consoles properly', async () => {
  const mainSha = await git.revision(repoA, 'main');
  const wtStarting = await git.createWorktree(repoA, 'console-start-rec', mainSha, undefined, { detached: true });
  const wtAlive = await git.createWorktree(repoA, 'console-alive-rec', mainSha, undefined, { detached: true });
  const wtDead = await git.createWorktree(repoA, 'console-dead-rec', mainSha, undefined, { detached: true });

  const cStarting = store.put('consoles', {
    id: 'start-rec',
    projectId: projectA.id,
    repoId: repoA.id,
    userId: operatorA.id,
    sha: mainSha,
    name: 'relay-console-start-rec',
    path: wtStarting,
    status: 'starting'
  });
  const cAlive = store.put('consoles', {
    id: 'alive-rec',
    projectId: projectA.id,
    repoId: repoA.id,
    userId: operatorA.id,
    sha: mainSha,
    name: 'relay-console-alive-rec',
    path: wtAlive,
    status: 'running',
    port: 49201
  });
  const cDead = store.put('consoles', {
    id: 'dead-rec',
    projectId: projectA.id,
    repoId: repoA.id,
    userId: operatorA.id,
    sha: mainSha,
    name: 'relay-console-dead-rec',
    path: wtDead,
    status: 'running',
    port: 49202
  });

  await recoverStartupState({
    inspectContainerRunning: async (name) => name === 'relay-console-alive-rec'
  });

  assert.equal(store.get('consoles', cStarting.id)?.status, 'failed');
  assert.equal(store.get('consoles', cAlive.id)?.status, 'running');
  assert.equal(store.get('consoles', cDead.id)?.status, 'stopped');
  assert.equal(store.get('consoles', cDead.id)?.port, null);

  // Maintenance: protects console-<id> worktree of running console & linked jobId, prunes old stopped console
  const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  const protectedJob = store.put('jobs', {
    repoId: repoA.id,
    projectId: projectA.id,
    authorId: operatorA.id,
    kind: 'implement',
    title: 'Linked console job',
    status: 'completed'
  });
  const unlinkedJob = store.put('jobs', {
    repoId: repoA.id,
    projectId: projectA.id,
    authorId: operatorA.id,
    kind: 'implement',
    title: 'Unlinked old job',
    status: 'completed'
  });
  store.db.prepare("UPDATE records SET data = json_set(data, '$.created', ?, '$.updated', ?) WHERE kind = 'jobs' AND id IN (?, ?)").run(oldIso, oldIso, protectedJob.id, unlinkedJob.id);
  store.put('consoles', { id: cAlive.id, jobId: protectedJob.id });
  store.db.prepare("UPDATE records SET data = json_set(data, '$.created', ?, '$.updated', ?) WHERE kind = 'consoles' AND id = ?").run(oldIso, oldIso, cDead.id);

  // Also test orphan console-<stale> dir past 24h
  const orphanConsoleDir = join(store.dataDir, 'worktrees', 'console-orphan-stale');
  await mkdir(orphanConsoleDir, { recursive: true });
  const staleTime = new Date(Date.now() - 48 * 3600_000);
  const { utimes } = await import('node:fs/promises');
  await utimes(orphanConsoleDir, staleTime, staleTime);
  await utimes(wtAlive, staleTime, staleTime);

  const maintResult = await runMaintenance({ reason: 'test', nowMs: Date.now() });
  assert.ok(maintResult.consolesPruned >= 1);
  assert.equal(store.get('consoles', cDead.id), undefined);
  assert.ok(!existsSync(wtDead));
  assert.ok(!existsSync(orphanConsoleDir));
  assert.ok(existsSync(wtAlive), 'live console worktree must never be pruned as orphan');
  assert.ok(store.get('jobs', protectedJob.id), 'job referenced by live console must be protected');

  // Cleanup remaining test fixtures & test repo/project cascade
  await consolesMod.removeConsole(cStarting.id);
  await consolesMod.removeConsole(cAlive.id);
  store.del('jobs', protectedJob.id);
  store.del('jobs', unlinkedJob.id);

  const projC = store.put('projects', { name: 'Cascade Project' });
  const srcC = join(dir, 'src-c');
  await initGitSourceRepo(srcC, { userName: 'Dev', userEmail: 'dev@example.com', files: { 'a.txt': '1\n' }, commitMessage: 'init c' });
  const repoC = await git.importRepository(srcC, 'repo-c', projC.id);
  const cCascade = await consolesMod.startConsole({ repo: repoC, user: owner });
  const grantCascade = store.put('previewGrants', { consoleId: cCascade.id, projectId: projC.id, hash: 'g-cascade', expires: Date.now() + 60000 });
  const grantOrphanConsole = store.put('previewGrants', { consoleId: 'missing-console', consoleProjectId: projC.id, hash: 'g-orphan', expires: Date.now() + 60000 });

  await deleteRepoCascade(repoC);
  assert.equal(store.get('consoles', cCascade.id), undefined);
  assert.equal(existsSync(cCascade.path), false);
  assert.equal(store.get('previewGrants', grantCascade.id), undefined);

  await deleteProjectCascade(projC);
  assert.equal(store.get('previewGrants', grantOrphanConsole.id), undefined);
  assert.equal((await lstat(join(dir, 'src-c')).catch(() => null))?.isDirectory(), true);
});

test('worker.ts emits sandbox_info IPC and execute.ts persists defaultSandboxImage and imageId on job record', async () => {
  const mockAi = await startOpenAISseMock(({ sendText }) => {
    sendText('Worker sandbox_info check done.');
  }, { id: 'worker-sandbox-info' });
  const noImgRepo = store.put('repos', {
    name: 'worker-noimg-repo',
    projectId: projectA.id,
    path: repoA.path,
    base: 'main',
    status: 'ready'
  });
  const conn = store.put('connections', {
    name: 'Worker Test Conn',
    provider: 'relay-fixture-con',
    ownerId: owner.id,
    status: 'connected',
    secret: store.encrypt({ type: 'api_key', key: 'k' }),
    config: {
      name: 'Fixture',
      api: 'openai-completions',
      baseUrl: mockAi.baseUrl,
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 8000, maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
    }
  });
  store.put('repos', { id: noImgRepo.id, connectionId: conn.id, model: 'fixture' });
  const job = enqueue({ repoId: noImgRepo.id, kind: 'review', title: 'Check sandbox_info', prompt: 'Say done.' }, owner);
  try {
    await runJob(job);
    const done = store.get('jobs', job.id)!;
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.image, defaultSandboxImage());
    assert.ok(done.imageId?.startsWith('sha256:'), `expected imageId, got ${done.imageId}`);
  } finally {
    await mockAi.close();
    const j = store.get('jobs', job.id);
    if (j?.path) await git.git(noImgRepo.path, 'worktree', 'remove', '--force', j.path).catch(() => {});
    store.del('jobs', job.id);
    store.del('connections', conn.id);
    store.del('repos', noImgRepo.id);
  }
});

test('concurrent stop/delete during slow startConsole cleans up container without resurrecting running state, and /api/stream hides consoles from viewers', async () => {
  const slowRepo = store.put('repos', {
    name: 'slow-console-repo',
    projectId: projectA.id,
    path: repoA.path,
    base: 'main',
    image: 'slow/sleep:1',
    status: 'ready'
  });

  // Subscribe to /api/stream as viewer and operatorA
  const viewerStreamAc = new AbortController();
  const opStreamAc = new AbortController();
  const addr = app.server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const readStreamChunks = async (token: string, ac: AbortController) => {
    const res = await fetch(`${baseUrl}/api/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
    const reader = res.body!.getReader();
    let buf = '';
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString('utf8');
        }
      } catch {}
    })();
    return () => buf;
  };
  const getViewerSse = await readStreamChunks(viewerAToken, viewerStreamAc);
  const getOpSse = await readStreamChunks(operatorAToken, opStreamAc);
  await new Promise((r) => setTimeout(r, 80));

  try {
    // 1. Concurrent stop while startConsole is in flight
    const startPromise = consolesMod.startConsole({ repo: slowRepo, user: operatorA });
    let startingRow: any;
    for (let i = 0; i < 40; i++) {
      startingRow = store.all('consoles').find((c) => c.repoId === slowRepo.id && c.status === 'starting');
      if (startingRow) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(startingRow, 'console should persist starting state while startSandbox is in flight');
    await consolesMod.stopConsole(startingRow.id);
    const resolved = await startPromise;
    assert.equal(resolved.status, 'stopped');
    assert.equal(store.get('consoles', startingRow.id)?.status, 'stopped');
    await consolesMod.removeConsole(startingRow.id);

    // 2. Concurrent delete while startConsole is in flight
    const startOutcome2 = consolesMod.startConsole({ repo: slowRepo, user: operatorA }).then(
      (val) => ({ ok: true as const, val }),
      (err) => ({ ok: false as const, err })
    );
    let startingRow2: any;
    for (let i = 0; i < 40; i++) {
      startingRow2 = store.all('consoles').find((c) => c.repoId === slowRepo.id && c.status === 'starting');
      if (startingRow2) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(startingRow2);
    await consolesMod.removeConsole(startingRow2.id);
    const outcome2 = await startOutcome2;
    assert.equal(outcome2.ok, false);
    assert.match(String(outcome2.err), /deleted while starting/);
    assert.equal(store.get('consoles', startingRow2.id), undefined);
    assert.equal(existsSync(startingRow2.path), false);

    // Wait for SSE flush (>60ms)
    await new Promise((r) => setTimeout(r, 150));
    const viewerSse = getViewerSse();
    const opSse = getOpSse();
    assert.ok(!viewerSse.includes('"consoles"'), `viewer SSE must never include consoles invalidations: ${viewerSse}`);
    assert.ok(opSse.includes('"consoles"'), `operator SSE should include consoles invalidations: ${opSse}`);
  } finally {
    viewerStreamAc.abort();
    opStreamAc.abort();
    store.del('repos', slowRepo.id);
  }
});

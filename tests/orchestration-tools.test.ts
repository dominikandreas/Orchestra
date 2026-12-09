import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, rm, realpath, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { initGitSourceRepo } from './helpers/git-fixture.js';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';

const { root } = await createTempRoot('orchestra-orch-tools-');

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const control = await import('../src/server/admin-control.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');
const conv = await import('../src/server/project-conversation.js');
const jobs = await import('../src/server/jobs.js');
const docker = await import('../src/server/docker.js');
const selfMod = await import('../src/server/self.js');

let owner: any;
let ownerDevice: any;
let operator: any;
let operatorDevice: any;
let project: any;
let otherProject: any;
let repo: any;
let otherRepo: any;
let connection: any;
const wireRequests: any[] = [];
const prevOrchestraInstallation = process.env.ORCHESTRA_INSTALLATION;

const mockAi = await startOpenAISseMock(({ body: parsed, send: chunk }) => {
 wireRequests.push(parsed);

 const lastMsg = (parsed.messages || []).at(-1);
 if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('WATCH_RELEASE_FIXTURE')) {
  const rel = s.all('releases').find((r) => r.status === 'building')!;
  chunk({
   role: 'assistant',
   tool_calls: [{
    index: 0,
    id: 'call_watch_rel',
    type: 'function',
    function: {
     name: 'watch_jobs',
     arguments: JSON.stringify({ releaseIds: [rel.id], resumeMessage: 'Propose deployment approval for ready release' })
    }
   }]
  });
  chunk({}, 'tool_calls');
 } else if (lastMsg?.role === 'tool' && JSON.stringify(parsed.messages).includes('WATCH_RELEASE_FIXTURE')) {
  chunk({ role: 'assistant', content: 'Watching release build.' });
  chunk({}, 'stop');
 } else if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('Propose deployment approval for ready release')) {
  chunk({ role: 'assistant', content: 'Release build settled and resumed cleanly.' });
  chunk({}, 'stop');
 } else {
  chunk({ role: 'assistant', content: 'Prompt captured.' });
  chunk({}, 'stop');
 }
}, { id: 'orch-fixture' });

async function until<T>(predicate: () => T | undefined | null | false, timeoutMs = 8000): Promise<T> {
 const deadline = Date.now() + timeoutMs;
 while (Date.now() < deadline) {
  const val = predicate();
  if (val) return val;
  await new Promise((r) => setTimeout(r, 20));
 }
 throw Error('Timed out waiting for condition');
}

beforeAll(async () => {
 owner = s.put('users', { name: 'Owner', role: 'owner' });
 ownerDevice = s.put('devices', { userId: owner.id });
 project = s.put('projects', { name: 'Main Project' });
 otherProject = s.put('projects', { name: 'Secret Project' });
 operator = s.put('users', { name: 'Operator', role: 'operator', projects: [project.id] });
 operatorDevice = s.put('devices', { userId: operator.id });
 s.put('users', { name: 'Outsider', role: 'operator', projects: [otherProject.id] });

 const src = join(root, 'repo-src');
 await mkdir(join(src, 'src', 'nested'), { recursive: true });
 await g.command('git', ['init', '-b', 'main', src]);
 await g.git(src, 'config', 'user.name', 'Test');
 await g.git(src, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(src, 'README.md'), '# Main Repo\n');
 await writeFile(join(src, 'src', 'app.ts'), '\n  export const greet = () => "hello";\nexport const answer = 42;\nexport const flag = "-special-prefix";\n');
 await writeFile(join(src, 'src', 'nested', 'helper.ts'), 'export function helperFn() { return "HELP_TOKEN"; }\n');
 await g.git(src, 'add', '.');
 await g.git(src, 'commit', '-m', 'Initial commit');
 repo = await g.importRepository(src, 'Main Repo', project.id, 'main');
 repo = s.put('repos', { id: repo.id, testCommand: 'npm test', requireReview: true, autonomy: 'prepare' });

 const src2 = join(root, 'other-src');
 await mkdir(src2, { recursive: true });
 await g.command('git', ['init', '-b', 'main', src2]);
 await g.git(src2, 'config', 'user.name', 'Test');
 await g.git(src2, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(src2, 'secret.ts'), 'export const secret = "TOP_SECRET_VALUE";\n');
 await g.git(src2, 'add', '.');
 await g.git(src2, 'commit', '-m', 'Secret init');
 otherRepo = await g.importRepository(src2, 'Other Repo', otherProject.id, 'main');

 connection = s.put('connections', {
  name: 'Fixture',
  provider: 'orch-tools-fixture',
  ownerId: owner.id,
  shared: true,
  projects: [project.id],
  status: 'connected',
  secret: s.encrypt({ type: 'api_key', key: 'fixture-key' }),
  config: {
   name: 'Fixture',
   api: 'openai-completions',
   baseUrl: mockAi.baseUrl,
   models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
  }
 });
});

afterAll(async () => {
 if (prevOrchestraInstallation === undefined) delete process.env.ORCHESTRA_INSTALLATION;
 else process.env.ORCHESTRA_INSTALLATION = prevOrchestraInstallation;
 await workspaceRuntime.shutdownWorkspace();
 await control.waitForAdminActions();
 await mockAi.close();
 await cleanupTempRoot(root, s.db);
});

test('unscoped host bash defaults cwd to dataDir, permits explicit host cwd in YOLO mode for admins, and prompt codifies orchestration workflow', async () => {
 const session = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
  mode: 'host',
  permissionMode: 'yolo'
 });

 const run = workspaceRuntime.startTurn(owner.id, ownerDevice.id, session.id, {
  message: 'Check orchestration prompt',
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false
 });
 await until(() => s.get('workspaceTurns', run.id)?.status === 'completed');

 const sysMsg = JSON.stringify(wireRequests.at(-1).messages.filter((m: any) => m.role === 'system' || m.role === 'developer'));
 assert.ok(!sysMsg.includes('Current installation source:'));
 for (const expected of ['repo_tree', 'repo_file', 'repo_search', 'merge_change', 'sync_self_sources', 'prepare_release', 'verify_docker_tests', 'request_admin_action']) {
  assert.ok(sysMsg.includes(expected), `Prompt missing ${expected}`);
 }

 const activeRun = s.put('workspaceTurns', {
  sessionId: session.id,
  projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
  authorId: owner.id,
  deviceId: ownerDevice.id,
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: true,
  allowCommands: true,
  status: 'running'
 });
 const tools = workspaceRuntime.workspaceTools(activeRun, undefined, new AbortController().signal);
 const invoke = async (name: string, args: any = {}) => JSON.parse((await tools.find((t) => t.name === name)!.execute('t', args)).content[0].text);

 const defaultCwdOut = await invoke('bash', { command: 'pwd' });
 assert.equal(await realpath(String(defaultCwdOut).trim()), await realpath(s.dataDir));

 // Explicit cwd anywhere (including worktrees / root) remains unrestricted in YOLO mode for admins
 const explicitDir = join(root, 'last-resort-dir');
 await mkdir(explicitDir, { recursive: true });
 const lastResortOut = await invoke('bash', { command: 'pwd && printf ok > recovered.txt', cwd: explicitDir });
 assert.equal(await realpath(String(lastResortOut).trim()), await realpath(explicitDir));
 assert.equal(await readFile(join(explicitDir, 'recovered.txt'), 'utf8'), 'ok');

 s.put('workspaceTurns', { id: activeRun.id, status: 'completed' });
});

test('repo_tree, repo_file, repo_search, and repo_commits work read-only and enforce project scope', async () => {
 const wt = await g.createWorktree(repo, 'feature-branch-inspect', 'main');
 await writeFile(join(wt, 'src', 'feature.ts'), 'export const branchOnly = "ON_FEATURE_BRANCH";\n');
 await g.git(wt, 'add', '.');
 await g.git(wt, 'commit', '-m', 'Feature commit');
 const featureBranch = await g.git(wt, 'branch', '--show-current');

 const adminSess = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
 const adminRun = s.put('workspaceTurns', { sessionId: adminSess.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const aTools = workspaceRuntime.workspaceTools(adminRun, undefined, new AbortController().signal);
 const callAdmin = async (name: string, args: any) => JSON.parse((await aTools.find((t) => t.name === name)!.execute('a', args)).content[0].text);

 const tree = await callAdmin('repo_tree', { repoId: repo.id, path: 'src', recursive: true, limit: 1 });
 assert.equal(tree.totalCount, 2);
 assert.equal(tree.files.length, 1);
 assert.equal(tree.truncated, true);

 const fileSlice = await callAdmin('repo_file', { repoId: repo.id, path: 'src/app.ts', startLine: 2, endLine: 4, lineNumbers: true });
 assert.equal(fileSlice.totalLines, 4);
 assert.equal(fileSlice.startLine, 2);
 assert.equal(fileSlice.endLine, 4);
 assert.match(fileSlice.content, /^2:   export const greet = \(\) => "hello";\n3: export const answer = 42;/m);

 // Search handles queries starting with '-' and line numbers align with repo_file
 const dashSearch = await callAdmin('repo_search', { repoId: repo.id, query: '-special-prefix' });
 assert.equal(dashSearch.count, 1);
 assert.equal(dashSearch.matches[0].path, 'src/app.ts');
 assert.equal(dashSearch.matches[0].line, 4);

 const branchSearch = await callAdmin('repo_search', { repoId: repo.id, ref: featureBranch, query: 'ON_FEATURE_BRANCH' });
 assert.equal(branchSearch.count, 1);
 assert.equal(branchSearch.matches[0].path, 'src/feature.ts');

 const missingSearch = await callAdmin('repo_search', { repoId: repo.id, query: 'DEFINITELY_NOT_FOUND_XYZ' });
 assert.equal(missingSearch.count, 0);
 assert.deepEqual(missingSearch.matches, []);

 const commits = await callAdmin('repo_commits', { repoId: repo.id, ref: featureBranch, limit: 5 });
 assert.equal(commits.commits.length, 2);
 assert.equal(commits.commits[0].message, 'Feature commit');

 // Self read-only checkout fallback works even before registerSelf() mutates store
 const reposBefore = s.all('repos').length;
 const fallbackSelf = join(root, 'fallback-self');
 await mkdir(join(fallbackSelf, 'src', 'server'), { recursive: true });
 await g.command('git', ['init', '-b', 'main', fallbackSelf]);
 await g.git(fallbackSelf, 'config', 'user.name', 'Test');
 await g.git(fallbackSelf, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(fallbackSelf, 'src', 'server', 'admin-agent.ts'), '// fixture\n');
 await g.git(fallbackSelf, 'add', '.');
 await g.git(fallbackSelf, 'commit', '-m', 'Self checkout fixture');
 process.env.ORCHESTRA_INSTALLATION = fallbackSelf;
 try {
  const selfTree = await callAdmin('repo_tree', { self: true, path: 'src/server' });
  assert.ok(selfTree.entries.some((e: any) => e.name === 'admin-agent.ts'));
  assert.equal(s.all('repos').length, reposBefore);
 } finally {
  if (prevOrchestraInstallation === undefined) delete process.env.ORCHESTRA_INSTALLATION;
  else process.env.ORCHESTRA_INSTALLATION = prevOrchestraInstallation;
 }

 // ORCHESTRA_INSTALLATION takes precedence over cwd even when cwd is a valid git repo
 const cwdGitRepo = join(root, 'cwd-git-repo');
 await initGitSourceRepo(cwdGitRepo, {
  files: { 'src/server/cwd-only.ts': '// cwd repo\n' },
  commitMessage: 'CWD repo fixture'
 });
 const prevCwd = process.cwd();
 process.chdir(cwdGitRepo);
 process.env.ORCHESTRA_INSTALLATION = fallbackSelf;
 try {
  const precedenceTree = await callAdmin('repo_tree', { self: true, path: 'src/server' });
  assert.ok(precedenceTree.entries.some((e: any) => e.name === 'admin-agent.ts'));
  assert.ok(!precedenceTree.entries.some((e: any) => e.name === 'cwd-only.ts'));

  delete process.env.ORCHESTRA_INSTALLATION;
  const cwdFallbackTree = await callAdmin('repo_tree', { self: true, path: 'src/server' });
  assert.ok(cwdFallbackTree.entries.some((e: any) => e.name === 'cwd-only.ts'));
 } finally {
  process.chdir(prevCwd);
  if (prevOrchestraInstallation === undefined) delete process.env.ORCHESTRA_INSTALLATION;
  else process.env.ORCHESTRA_INSTALLATION = prevOrchestraInstallation;
 }

 // Ref / path injection guards
 await assert.rejects(() => callAdmin('repo_file', { repoId: repo.id, path: 'src/app.ts', ref: '--exec=evil' }), /Invalid ref/);
 await assert.rejects(() => callAdmin('repo_file', { repoId: repo.id, path: '../secret' }), /Invalid path/);
 await assert.rejects(() => callAdmin('repo_search', { repoId: repo.id, query: 'x', ref: 'HEAD:src' }), /Invalid ref/);

 // Project coordinator scoping
 const pThread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, undefined, true);
 const pRun = s.put('workspaceTurns', { sessionId: pThread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const pTools = workspaceRuntime.workspaceTools(pRun, undefined, new AbortController().signal);
 const callProj = async (name: string, args: any) => JSON.parse((await pTools.find((t) => t.name === name)!.execute('p', args)).content[0].text);

 const pSearch = await callProj('repo_search', { repoId: repo.id, query: 'HELP_TOKEN', path: 'src/nested' });
 assert.equal(pSearch.count, 1);
 assert.equal(pSearch.matches[0].path, 'src/nested/helper.ts');

 await assert.rejects(() => callProj('repo_tree', { repoId: otherRepo.id }), /access denied/);
 await assert.rejects(() => callProj('repo_file', { repoId: otherRepo.id, path: 'secret.ts' }), /access denied/);
 await assert.rejects(() => callProj('repo_search', { repoId: otherRepo.id, query: 'TOP_SECRET_VALUE' }), /access denied/);
 await assert.rejects(() => callProj('repo_commits', { repoId: otherRepo.id }), /access denied/);

 s.put('workspaceTurns', { id: adminRun.id, status: 'completed' });
 s.put('workspaceTurns', { id: pRun.id, status: 'completed' });
});

test('selectQueuedJobsToStart runs parallel mutating jobs on different changes of the same repo', () => {
 const mut1 = { id: 'm1', repoId: 'r1', changeId: 'c1', kind: 'implement', created: '2026-01-01T00:00:01Z' } as any;
 const mut2 = { id: 'm2', repoId: 'r1', changeId: 'c2', kind: 'implement', created: '2026-01-01T00:00:02Z' } as any;
 const rev1 = { id: 'rev1', repoId: 'r1', changeId: 'c1', kind: 'review', created: '2026-01-01T00:00:03Z' } as any;
 const rev2 = { id: 'rev2', repoId: 'r1', changeId: 'c2', kind: 'review', created: '2026-01-01T00:00:04Z' } as any;
 const test2 = { id: 't2', repoId: 'r1', changeId: 'c2', kind: 'test', created: '2026-01-01T00:00:05Z' } as any;
 const resA = { id: 'resA', repoId: 'r1', kind: 'review', created: '2026-01-01T00:00:06Z' } as any;
 const resB = { id: 'resB', repoId: 'r1', kind: 'review', created: '2026-01-01T00:00:07Z' } as any;

 // Active mutating job on (r1, c1): queued mutating job on a *different* change (c2) now
 // starts in parallel; read-only jobs touching a change with a running/starting mutating
 // job stay serialized, change-less reviews still flow.
 const pickedWithActiveMut = jobs.selectQueuedJobsToStart([mut1], [mut2, rev1, rev2, test2, resA, resB], 4);
 assert.deepEqual(pickedWithActiveMut.map((j) => j.id), ['m2', 'resA', 'resB']);

 assert.deepEqual(jobs.selectQueuedJobsToStart([rev1], [rev1, rev2, rev2], 4).map(j => j.id), ['rev2']);

 // No active jobs: two mutating jobs on different changes dispatch together (created order
 // preserved); the review on c2 yields to the just-started mutating job on c2.
 const pickedFresh = jobs.selectQueuedJobsToStart([], [resA, resB, rev2, mut2, mut1], 4);
 assert.deepEqual(pickedFresh.map((j) => j.id), ['m1', 'm2', 'resA', 'resB']);
});

test('selectQueuedJobsToStart enforces per-change exclusion, per-repo mutating cap, and test-run cap', () => {
 const m = (id: string, changeId?: string, repoId = 'r1', kind = 'implement', created = '2026-01-01T00:00:01Z') =>
  ({ id, repoId, changeId, kind, created }) as any;
 const t = (id: string, changeId?: string, created = '2026-01-01T00:00:01Z') =>
  ({ id, repoId: 'r1', changeId, kind: 'test', created }) as any;
 const r = (id: string, changeId?: string, created = '2026-01-01T00:00:01Z') =>
  ({ id, repoId: 'r1', changeId, kind: 'review', created }) as any;

 // Same changeId still serializes: active implement(c1) blocks queued implement(c1) but not implement(c2).
 assert.deepEqual(
  jobs.selectQueuedJobsToStart([m('a', 'c1')], [m('same', 'c1', 'r1', 'implement', '2026-01-01T00:00:02Z'), m('diff', 'c2', 'r1', 'implement', '2026-01-01T00:00:03Z')], 4).map((j) => j.id),
  ['diff'],
 );

 // Read-only on a mutating change stays blocked in both directions.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart([m('a', 'c1')], [r('rev', 'c1', '2026-01-01T00:00:02Z')], 4).map((j) => j.id),
  [],
 );
 assert.deepEqual(
  jobs.selectQueuedJobsToStart([r('rev', 'c1', '2026-01-01T00:00:01Z')], [m('mut', 'c1', 'r1', 'implement', '2026-01-01T00:00:02Z')], 4).map((j) => j.id),
  [],
 );

 // Per-repo mutating cap defaults to the global cap (4 here): two running mutating jobs
 // still admit a third on another change; four running block a fifth.
 const twoRunning = [m('a', 'c1'), m('b', 'c2', 'r1', 'implement', '2026-01-01T00:00:02Z')];
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(twoRunning, [m('c', 'c3', 'r1', 'implement', '2026-01-01T00:00:03Z')], 4).map((j) => j.id),
  ['c'],
 );
 const fourRunning = [...twoRunning, m('c', 'c3', 'r1', 'implement', '2026-01-01T00:00:03Z'), m('d', 'c4', 'r1', 'implement', '2026-01-01T00:00:04Z')];
 // NOTE: maxConcurrent=6 here so the block comes from the per-repo cap (4), not the global cap.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(fourRunning, [m('e', 'c5', 'r1', 'implement', '2026-01-01T00:00:05Z')], 6).map((j) => j.id),
  [],
 );
 // Explicit env-style override still wins: lowering the cap re-serializes earlier.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(twoRunning, [m('c', 'c3', 'r1', 'implement', '2026-01-01T00:00:03Z')], 4, { maxMutatingPerRepo: 2 }).map((j) => j.id),
  [],
 );
 // Explicitly raising the cap admits it beyond the default; other repos are unaffected by r1 saturation.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(fourRunning, [m('e', 'c5', 'r1', 'implement', '2026-01-01T00:00:05Z')], 6, { maxMutatingPerRepo: 5 }).map((j) => j.id),
  ['e'],
 );
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(twoRunning, [m('other', 'c9', 'r2', 'implement', '2026-01-01T00:00:03Z')], 4).map((j) => j.id),
  ['other'],
 );

 // Test-run cap: a running test blocks further test jobs but not reviews.
 const runningTest = [t('t1', 'c1')];
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(runningTest, [t('t2', 'c2', '2026-01-01T00:00:02Z'), r('rev', 'c3', '2026-01-01T00:00:03Z')], 4, { maxConcurrentTests: 1 }).map((j) => j.id),
  ['rev'],
 );
 // Queued ordering is preserved: a blocked test does not hold back later reviews.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart(runningTest, [t('t2', 'c2', '2026-01-01T00:00:02Z'), r('revA', undefined, '2026-01-01T00:00:03Z'), r('revB', undefined, '2026-01-01T00:00:04Z')], 4, { maxConcurrentTests: 1 }).map((j) => j.id),
  ['revA', 'revB'],
 );

 // Global cap still wins over per-repo parallelism.
 assert.deepEqual(
  jobs.selectQueuedJobsToStart([m('a', 'c1')], [m('b', 'c2', 'r1', 'implement', '2026-01-01T00:00:02Z')], 1).map((j) => j.id),
  [],
 );
});

test('maxMutatingPerRepo defaults to the global concurrent-jobs cap unless overridden', () => {
 const savedGlobal = process.env.ORCHESTRA_MAX_CONCURRENT_JOBS;
 const savedOverride = process.env.ORCHESTRA_MAX_MUTATING_PER_REPO;
 const savedRelay = process.env.RELAY_MAX_MUTATING_PER_REPO;
 try {
  delete process.env.ORCHESTRA_MAX_MUTATING_PER_REPO;
  delete process.env.RELAY_MAX_MUTATING_PER_REPO;
  delete process.env.ORCHESTRA_MAX_CONCURRENT_JOBS;
  assert.equal(jobs.maxMutatingPerRepo(), 4);
  process.env.ORCHESTRA_MAX_CONCURRENT_JOBS = '6';
  assert.equal(jobs.maxMutatingPerRepo(), 6);
  process.env.ORCHESTRA_MAX_MUTATING_PER_REPO = '2';
  assert.equal(jobs.maxMutatingPerRepo(), 2);
 } finally {
  if(savedGlobal === undefined) delete process.env.ORCHESTRA_MAX_CONCURRENT_JOBS; else process.env.ORCHESTRA_MAX_CONCURRENT_JOBS = savedGlobal;
  if(savedOverride === undefined) delete process.env.ORCHESTRA_MAX_MUTATING_PER_REPO; else process.env.ORCHESTRA_MAX_MUTATING_PER_REPO = savedOverride;
  if(savedRelay === undefined) delete process.env.RELAY_MAX_MUTATING_PER_REPO; else process.env.RELAY_MAX_MUTATING_PER_REPO = savedRelay;
 }
});

test('docker startSandbox mounts per-scope bun-cache and npm-cache only for writable sandboxes', async () => {
 const binDir = join(root, 'mock-bin');
 const dockerLog = join(root, 'docker-args.log');
 await mkdir(binDir, { recursive: true });
 await writeFile(join(binDir, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dockerLog}'\nif [ "$1" = "inspect" ]; then case "$4" in test-direct) printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}' ;; *) printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}' ;; esac; fi\nexit 0\n`, { mode: 0o700 });
 const oldPath = process.env.PATH;
 process.env.PATH = `${binDir}:${oldPath}`;
 const wt = await g.createWorktree(repo, 'docker-cache-wt', 'main');
 try {
  await docker.startSandbox('test-rw', wt, 'oven/bun:1.4.5-debian', false, { cacheKey: 'repo-123' });
  await docker.startSandbox('test-ro', wt, 'oven/bun:1.4.5-debian', true, { cacheKey: 'repo-123' });
  const allLines = () => readFile(dockerLog, 'utf8').then((t) => t.trim().split('\n'));
  const runLines = async () => (await allLines()).filter((l) => l.startsWith('run '));
  const lines = await runLines();
  assert.equal(lines.length, 2);
  // Each start is followed by a host-side proof against the container's actual mount
  // table; no command is executed inside the container itself.
  assert.equal((await allLines()).filter((l) => l.startsWith('inspect --format {"Mounts":{{json .Mounts}},"HostConfig":{{json .HostConfig}}') && l.includes(' test-')).length, 2);
  assert.ok(!(await allLines()).some((l) => l.startsWith('exec ')), 'sandbox startup must not exec inside the container');
  for (const line of lines) {
   assert.ok(line.includes('type=bind,source=/dev/null,target=/workspace/.git,readonly'));
   assert.ok(!line.includes('/orchestra-git'));
   assert.ok(!line.includes(`source=${wt}/.git`));
  }
  assert.match(lines[0], /target=\/bun-cache/);
  assert.match(lines[0], /BUN_INSTALL_CACHE_DIR=\/bun-cache/);
  assert.match(lines[0], /target=\/npm-cache/);
  assert.match(lines[0], /npm_config_cache=\/npm-cache/);
  assert.match(lines[0], /npm_config_prefer_offline=true/);
  assert.ok(existsSync(join(s.dataDir, 'bun-cache', 'repo-123')));
  assert.ok(existsSync(join(s.dataDir, 'npm-cache', 'repo-123')));
  assert.ok(!lines[1].includes('/bun-cache'), 'Read-only sandbox must not mount writable bun cache');
  assert.ok(!lines[1].includes('/npm-cache'), 'Read-only sandbox must not mount writable npm cache');
  const plain = join(root, 'sandbox-direct-repo');
  await mkdir(join(plain, '.git'), { recursive: true });
  await writeFile(join(plain, '.git', 'credentials'), 'secret');
  await docker.startSandbox('test-direct', plain, 'oven/bun:1.4.5-debian', true);
  const directLine = (await runLines())[2];
  assert.ok(directLine.includes('--tmpfs /workspace/.git:ro,noexec,nosuid,nodev'));
  assert.ok(!directLine.includes(`source=${plain}/.git`));
  assert.ok(!directLine.includes('/orchestra-git'));
  const hostile = join(root, 'sandbox-hostile');
  await mkdir(hostile, { recursive: true });
  await symlink(join(plain, '.git'), join(hostile, '.git'));
  await assert.rejects(docker.startSandbox('test-hostile', hostile, 'oven/bun:1.4.5-debian'), /Unsupported sandbox Git metadata/);
  assert.equal((await runLines()).length, 3);

 } finally {
  process.env.PATH = oldPath;
 }
});

test('merge_change enforces gates without force-merge audit; release watch resumes admin turn; flexible self start_job works', async () => {
 const wt = await g.createWorktree(repo, 'gate-merge-wt', 'main');
 await writeFile(join(wt, 'merged.txt'), 'clean change\n');
 await g.git(wt, 'add', '.');
 await g.git(wt, 'commit', '-m', 'Add merged.txt');
 const branch = await g.git(wt, 'branch', '--show-current');
 const change = await g.createChange(repo, branch, 'main', 'Clean gated merge', owner.id);

 const thread = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host', permissionMode: 'manual' });
 const run = s.put('workspaceTurns', { sessionId: thread.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
 const callTool = async (name: string, args: any = {}) => JSON.parse((await tools.find((t) => t.name === name)!.execute('m', args)).content[0].text);

 // Provider tool metadata is not a security boundary: exercise raw runtime arguments.
 const beforeJobs = s.all('jobs').length;
 const beforePipelines = s.all('changePipelines').length;
 for (const extra of [
  { authorId: owner.id }, { connectionId: connection.id }, { model: 'injected' },
  { status: 'running' }, { path: '/tmp/escape' }, { deploymentId: 'other' },
  { workspaceTurnId: 'forged' }, JSON.parse('{"__proto__":{"admin":true}}'),
  { kind: 'system' }, { standalone: 'true' }, { reviewAfter: 1 }
 ]) {
  await assert.rejects(() => callTool('start_job', { repoId: repo.id, kind: 'review', ...extra }));
 }
 assert.equal(s.all('jobs').length, beforeJobs);
 assert.equal(s.all('changePipelines').length, beforePipelines);

 // Fails while tests and review are missing
 await assert.rejects(() => callTool('merge_change', { changeId: change.id }), /test run|review/i);

 // Satisfy gates -> merge_change succeeds and logs change.merge (not change.force_merge)
 s.put('checks', { changeId: change.id, repoId: repo.id, sourceSha: change.sourceSha, targetSha: change.targetSha, status: 'passed' });
 s.put('reviews', { changeId: change.id, sourceSha: change.sourceSha, targetSha: change.targetSha, verdict: 'approved', body: 'LGTM', authorId: owner.id });
 const merged = await callTool('merge_change', { changeId: change.id, sourceSha: change.sourceSha, targetSha: change.targetSha });
 assert.equal(merged.status, 'merged');
 assert.ok(merged.mergedSha);
 assert.equal(s.all('audit').filter((a) => a.action === 'change.force_merge' && a.target === change.id).length, 0);
 assert.equal(s.all('audit').filter((a) => a.action === 'change.merge' && a.target === change.id).length, 1);

 // Seed a minimal local self repository so self_status, sync_self_sources, start_job(self=true), and verify_docker_tests run cleanly
 const selfInstall = join(root, 'self-install');
 await mkdir(join(selfInstall, 'tests'), { recursive: true });
 await g.command('git', ['init', '-b', 'main', selfInstall]);
 await g.git(selfInstall, 'config', 'user.name', 'Test');
 await g.git(selfInstall, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(selfInstall, 'tests', 'mini.test.ts'), `import { test } from 'bun:test';\nimport assert from 'node:assert/strict';\ntest('mini ok', () => assert.equal(1 + 1, 2));\n`);
 await g.git(selfInstall, 'add', '.');
 await g.git(selfInstall, 'commit', '-m', 'Self baseline');
 const baseSha = await g.git(selfInstall, 'rev-parse', 'HEAD');
 const selfRepo = await g.importRepository(selfInstall, 'Orchestra Self', project.id, 'main');
 s.put('repos', { id: selfRepo.id, self: true, requireReview: true, testCommand: 'npm test' });
 const mirror = join(s.dataDir, 'self-source');
 await rm(mirror, { recursive: true, force: true });
 await g.command('git', ['clone', selfRepo.path, mirror]);
 process.env.ORCHESTRA_INSTALLATION = selfInstall;

 // Flexible self start_job: initialStage='implement', standalone read-only review, and reject standalone implement
 const implPipe = await callTool('start_job', { self: true, title: 'Direct impl', prompt: 'Implement X', kind: 'implement', initialStage: 'implement' });
 assert.equal(implPipe.pipeline.stage, 'implement');
 assert.equal(implPipe.pipeline.mode, 'adaptive');

 const auditJob = await callTool('start_job', { self: true, title: 'Audit context', prompt: 'Audit only', kind: 'review' });
 assert.equal(auditJob.kind, 'review');
 assert.equal(auditJob.status, 'queued');

 await assert.rejects(() => callTool('start_job', { self: true, title: 'Bad standalone', prompt: 'No', kind: 'implement', standalone: true }), /Only read-only/);

 // Advance managed main and test self_status + sync_self_sources
 const selfWt = await g.createWorktree(selfRepo, 'self-sync-wt', 'main');
 await writeFile(join(selfWt, 'feature.txt'), 'synced\n');
 await g.git(selfWt, 'add', '.');
 await g.git(selfWt, 'commit', '-m', 'Advance main');
 const nextSha = await g.git(selfWt, 'rev-parse', 'HEAD');
 await g.git(selfRepo.path, 'update-ref', 'refs/heads/main', nextSha, baseSha);

 const statusBefore = await callTool('self_status', {});
 assert.equal(statusBefore.sources.managed.sha, nextSha);
 assert.equal(statusBefore.sources.installation.sha, baseSha);

 const synced = await callTool('sync_self_sources', {});
 assert.equal(synced.ok, true);
 assert.equal(await g.git(selfInstall, 'rev-parse', 'HEAD'), nextSha);
 assert.equal(await g.git(mirror, 'rev-parse', 'HEAD'), nextSha);

 // verify_docker_tests: manual approval gates execution, then approval executes pinned mini.test.ts cleanly
 const proposedVerify = await callTool('verify_docker_tests', { sha: nextSha, testFiles: ['tests/mini.test.ts'], reason: 'Verify pinned self tests' });
 assert.equal(proposedVerify.status, 'awaiting_approval');
 await control.decideAction(proposedVerify.id, 'approve', owner.id);
 await control.waitForAdminActions();
 const finishedVerify = s.get('adminActions', proposedVerify.id)!;
 assert.equal(finishedVerify.status, 'completed', finishedVerify.error);
 assert.equal(finishedVerify.result.ok, true);
 assert.equal(finishedVerify.result.sha, nextSha);
 assert.match(finishedVerify.result.summary, /1\s+pass\b/);

 // Reject mismatched SHA, unknown SHA, or tampered artifactDigest on release verification
 const fakeRelDir = await g.createWorktree(selfRepo, 'fake-release', 'main');
 const relSha = await g.git(fakeRelDir, 'rev-parse', 'HEAD');
 const relDigest = await selfMod.releaseFingerprint(fakeRelDir);
 const badRel = s.put('releases', { repoId: selfRepo.id, sha: relSha, evidenceSha: relSha, artifactDigest: relDigest, path: fakeRelDir, status: 'ready' });
 await assert.rejects(() => selfMod.runDockerVerification('act-bad', { sha: baseSha, releaseId: badRel.id, suite: 'docker', timeout: 30 }), /SHA changed/);
 await writeFile(join(fakeRelDir, 'feature.txt'), 'tampered\n');
 await assert.rejects(() => selfMod.runDockerVerification('act-tamper', { sha: relSha, releaseId: badRel.id, suite: 'docker', timeout: 30 }), /source changed|artifacts changed/);
 await assert.rejects(() => selfMod.runDockerVerification('act-unknown', { sha: '0'.repeat(40), suite: 'docker', timeout: 30 }));

 // YOLO mode verify_docker_tests with dynamic suite='docker' detection
 await writeFile(join(selfWt, 'tests', 'docker-gated.test.ts'), `import { test } from 'bun:test';\nimport assert from 'node:assert/strict';\ntest('docker flag enabled', () => assert.equal(process.env.ORCHESTRA_DOCKER_TEST, '1'));\n`);
 await g.git(selfWt, 'add', '.');
 await g.git(selfWt, 'commit', '-m', 'Add docker-gated test');
 const dockerTestSha = await g.git(selfWt, 'rev-parse', 'HEAD');
 await g.git(selfRepo.path, 'update-ref', 'refs/heads/main', dockerTestSha, nextSha);

 s.put('workspaceSessions', { id: thread.id, permissionMode: 'yolo' });
 const yoloVerify = await callTool('verify_docker_tests', { sha: dockerTestSha, suite: 'docker', reason: 'YOLO verify docker suite' });
 assert.equal(yoloVerify.status, 'completed', yoloVerify.error);
 const parsedYoloResult = JSON.parse(yoloVerify.result);
 assert.equal(parsedYoloResult.ok, true);
 assert.deepEqual(parsedYoloResult.testFiles, ['tests/docker-gated.test.ts']);

 // wait_for_jobs supports releaseIds
 const waitRel = s.put('releases', { repoId: selfRepo.id, sha: dockerTestSha, status: 'building' });
 setTimeout(() => { s.put('releases', { id: waitRel.id, status: 'ready', health: 'passed' }); }, 60);
 const waitedRel = await callTool('wait_for_jobs', { releaseIds: [waitRel.id], timeoutSeconds: 5 });
 assert.equal(waitedRel.timedOut, false);
 assert.equal(waitedRel.allDone, true);
 assert.equal(waitedRel.releases[0].status, 'ready');

 s.put('workspaceTurns', { id: run.id, status: 'completed' });

 // Project agent cannot watch releaseIds
 const pThread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, undefined, true);
 const pRun = s.put('workspaceTurns', { sessionId: pThread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const pTools = workspaceRuntime.workspaceTools(pRun, undefined, new AbortController().signal);
 await assert.rejects(() => pTools.find((t: any) => t.name === 'watch_jobs')!.execute('pw', { releaseIds: [badRel.id], resumeMessage: 'No' }), /not available to project agents/);
 s.put('workspaceTurns', { id: pRun.id, status: 'completed' });

 // watch_jobs on releaseIds resumes Global Admin Workspace session automatically when release becomes ready
 const rel = s.put('releases', { repoId: selfRepo.id, sha: nextSha, status: 'building' });
 const watchThread = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
 const watchTurn = workspaceRuntime.startTurn(owner.id, ownerDevice.id, watchThread.id, {
  message: 'WATCH_RELEASE_FIXTURE',
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false
 });
 await until(() => s.get('workspaceTurns', watchTurn.id)?.status === 'completed');
 const relWatch = s.all('agentWatches').find((w) => w.threadId === watchThread.id && w.status === 'watching')!;
 assert.ok(relWatch);
 assert.deepEqual(relWatch.releaseIds, [rel.id]);

 s.put('releases', { id: rel.id, status: 'ready', health: 'passed', artifactDigest: 'digest-ok' });
 const resumedRun = await until(() => s.all('workspaceTurns').find((r) => r.sessionId === watchThread.id && r.id !== watchTurn.id && r.status === 'completed'));
 assert.equal(resumedRun.watchId, relWatch.id);
 assert.equal(s.get('agentWatches', relWatch.id)?.status, 'triggered');
 assert.ok(s.allEvents(watchThread.id).some((e: any) => e.type === 'result' && String(e.data?.text || '').includes('Release build settled and resumed cleanly')));
});

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

let suiteRoot = '';
let store: typeof import('../src/server/store.js');
let gitMod: typeof import('../src/server/git.js');
let gitProc: typeof import('../src/server/git-process.js');
let dockerMod: typeof import('../src/server/docker.js');
let appMod: typeof import('../src/server/app.js');

before(async () => {
 ({ root: suiteRoot } = await createTempRoot('orchestra-sandbox-git-'));
 store = await import('../src/server/store.js');
 gitMod = await import('../src/server/git.js');
 gitProc = await import('../src/server/git-process.js');
 dockerMod = await import('../src/server/docker.js');
 appMod = await import('../src/server/app.js');
});

after(async () => {
 await cleanupTempRoot(suiteRoot, store?.db);
});

test('Docker hides linked and non-linked Git metadata', { skip: process.env.ORCHESTRA_DOCKER_TEST !== '1' }, async () => {
 const root = await mkdtemp(join(suiteRoot, 'git-layout-'));
 const name = 'orchestra-git-layout-' + process.pid;
 try {
  const source = join(root, 'source');
  await gitMod.command('git', ['init', '-b', 'main', source]);
  await gitMod.git(source, 'config', 'user.name', 'Test');
  await gitMod.git(source, 'config', 'user.email', 'test@localhost');
  await writeFile(join(source, 'file'), 'original');
  await gitMod.git(source, 'add', '.');
  await gitMod.git(source, 'commit', '-m', 'base');
  const repo = await gitMod.importRepository(source, 'Test', 'project');
  const path = await gitMod.createWorktree(repo, 'fixture', 'main');
  const commonDir = await gitMod.git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  await writeFile(join(commonDir, 'legacy-credentials'), 'common-secret');
  const worktreeDir = await gitMod.git(path, 'rev-parse', '--absolute-git-dir');
  await writeFile(join(worktreeDir, 'config.worktree'), 'worktree-secret');
  await dockerMod.startSandbox(name, path, 'node:24-bookworm', true);
  let out = '';
  assert.equal((await dockerMod.dockerExec(name, 'cat .git; test ! -e /orchestra-git', (b) => { out += b; })).exitCode, 0);
  assert.notEqual((await dockerMod.dockerExec(name, 'git rev-parse HEAD', () => {})).exitCode, 0);
  assert.doesNotMatch(out, /common-secret|worktree-secret|worktrees\//);
  await dockerMod.stopSandbox(name);
  await writeFile(join(source, '.git', 'legacy-credentials'), 'nonlinked-secret');
  await dockerMod.startSandbox(name, source, 'node:24-bookworm', true);
  let direct = '';
  const directResult = await dockerMod.dockerExec(name, 'cat .git/legacy-credentials', (b) => { direct += b; });
  assert.notEqual(directResult.exitCode, 0);
  assert.notEqual((await dockerMod.dockerExec(name, 'git rev-parse HEAD', () => {})).exitCode, 0);
  assert.doesNotMatch(direct, /nonlinked-secret/);
 } finally {
  await dockerMod.stopSandbox(name);
  await rm(root, { recursive: true, force: true });
 }
});

test('streamRepoRaw hardens active/scriptable files against stored XSS and preserves safe inline media', async () => {
 const root = await mkdtemp(join(suiteRoot, 'raw-xss-'));
 const source = join(root, 'source');
 await gitMod.command('git', ['init', '-b', 'main', source]);
 await gitMod.git(source, 'config', 'user.name', 'Test');
 await gitMod.git(source, 'config', 'user.email', 'test@localhost');

 const fixtures: Array<{ path: string; body: Buffer }> = [
  { path: 'index.html', body: Buffer.from('<script>alert(1)</script>') },
  { path: 'page.htm', body: Buffer.from('<h1>htm</h1>') },
  { path: 'doc.xhtml', body: Buffer.from('<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(2)</script></html>') },
  { path: 'vector.svg', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(3)"/>') },
  { path: 'app.js', body: Buffer.from('console.log("xss")') },
  { path: 'mod.mjs', body: Buffer.from('export default 1;') },
  { path: 'feed.xml', body: Buffer.from('<?xml version="1.0"?><root/>') },
  { path: 'notes.txt', body: Buffer.from('plain text\n') },
  { path: 'empty.txt', body: Buffer.alloc(0) },
  { path: 'photo.png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { path: 'clip.mp4', body: Buffer.from('ftypmp42') },
  { path: 'tune.mp3', body: Buffer.from('ID3') },
  { path: 'spec.pdf', body: Buffer.from('%PDF-1.4\n') },
  { path: 'sub/nested.txt', body: Buffer.from('nested') }
 ];
 await mkdir(join(source, 'sub'), { recursive: true });
 for (const f of fixtures) await writeFile(join(source, f.path), f.body);
 await gitMod.git(source, 'add', '.');
 await gitMod.git(source, 'commit', '-m', 'raw fixtures');

 const project = store.put('projects', { name: 'Raw XSS Project' });
 const repo = await gitMod.importRepository(source, 'RawRepo', project.id);
 const inv = store.issueInvite(undefined, 'owner');
 const { token } = store.redeemInvite(inv.token, 'RawOwner');
 const app = await appMod.createApp();

 try {
  const activeFiles = ['index.html', 'page.htm', 'doc.xhtml', 'vector.svg', 'app.js', 'mod.mjs', 'feed.xml', 'notes.txt', 'empty.txt'];
  for (const filePath of activeFiles) {
   const res = await app.inject({
    method: 'GET',
    url: `/api/repos/${repo.id}/raw?ref=main&path=${encodeURIComponent(filePath)}`,
    headers: { authorization: `Bearer ${token}` }
   });
   assert.equal(res.statusCode, 200, `${filePath} should return 200`);
   assert.equal(res.headers['x-content-type-options'], 'nosniff');
   assert.equal(res.headers['content-security-policy'], 'sandbox', `${filePath} CSP must remain sandbox`);
   assert.equal(res.headers['x-frame-options'], 'DENY');
   assert.match(String(res.headers['content-disposition']), /^attachment; filename="/, `${filePath} must be forced to attachment`);
   const expected = fixtures.find((f) => f.path === filePath)!.body;
   assert.deepEqual(res.rawPayload, expected);
  }

  const inlineFiles: Array<{ path: string; frameOptions: string; ct: string }> = [
   { path: 'photo.png', frameOptions: 'DENY', ct: 'image/png' },
   { path: 'clip.mp4', frameOptions: 'DENY', ct: 'video/mp4' },
   { path: 'tune.mp3', frameOptions: 'DENY', ct: 'audio/mpeg' },
   { path: 'spec.pdf', frameOptions: 'SAMEORIGIN', ct: 'application/pdf' }
  ];
  for (const item of inlineFiles) {
   const res = await app.inject({
    method: 'GET',
    url: `/api/repos/${repo.id}/raw?ref=main&path=${encodeURIComponent(item.path)}`,
    headers: { authorization: `Bearer ${token}` }
   });
   assert.equal(res.statusCode, 200, `${item.path} should return 200`);
   assert.equal(res.headers['content-type'], item.ct);
   assert.equal(res.headers['x-content-type-options'], 'nosniff');
   assert.equal(res.headers['content-security-policy'], 'sandbox');
   assert.equal(res.headers['x-frame-options'], item.frameOptions);
   assert.match(String(res.headers['content-disposition']), /^inline; filename="/);
   const expected = fixtures.find((f) => f.path === item.path)!.body;
   assert.deepEqual(res.rawPayload, expected);
  }

  // Missing file and tree directory must return 404; traversal and flag-like inputs must return 400.
  const missingRes = await app.inject({
   method: 'GET',
   url: `/api/repos/${repo.id}/raw?ref=main&path=does-not-exist.txt`,
   headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(missingRes.statusCode, 404);

  const treeRes = await app.inject({
   method: 'GET',
   url: `/api/repos/${repo.id}/raw?ref=main&path=sub`,
   headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(treeRes.statusCode, 404);

  const traversalRes = await app.inject({
   method: 'GET',
   url: `/api/repos/${repo.id}/raw?ref=main&path=${encodeURIComponent('../etc/passwd')}`,
   headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(traversalRes.statusCode, 400);

  const flagRefRes = await app.inject({
   method: 'GET',
   url: `/api/repos/${repo.id}/raw?ref=${encodeURIComponent('--upload-pack=evil')}&path=notes.txt`,
   headers: { authorization: `Bearer ${token}` }
  });
  assert.equal(flagRefRes.statusCode, 400);
 } finally {
  await app.close();
 }
});

test('unified safe Git runner strips GIT_* env, disables hooks, bounds output, and searches safely', async () => {
 const root = await mkdtemp(join(suiteRoot, 'safe-git-'));
 const repoDir = join(root, 'repo');
 const decoyDir = join(root, 'decoy');
 const hookMarker = join(root, 'hook-ran.txt');

 await gitMod.command('git', ['init', '-b', 'main', decoyDir]);
 await gitMod.command('git', ['init', '-b', 'main', repoDir]);
 await gitMod.git(repoDir, 'config', 'user.name', 'Tester');
 await gitMod.git(repoDir, 'config', 'user.email', 'tester@localhost');

 // Install a malicious post-commit hook that would create hookMarker if core.hooksPath were not /dev/null.
 const hookPath = join(repoDir, '.git', 'hooks', 'post-commit');
 await writeFile(hookPath, `#!/bin/sh\necho pwned > '${hookMarker}'\n`, { mode: 0o755 });
 await chmod(hookPath, 0o755);

 // Poison ambient GIT_* env vars to verify cleanGitEnvironment strips them for command(), git(), and repoSearch().
 const prevGitDir = process.env.GIT_DIR;
 const prevGitWorkTree = process.env.GIT_WORK_TREE;
 process.env.GIT_DIR = join(decoyDir, '.git');
 process.env.GIT_WORK_TREE = decoyDir;

 try {
  await writeFile(join(repoDir, 'a.txt'), 'needle line 1\nneedle line 2\nneedle line 3\n');
  await writeFile(join(repoDir, 'b.txt'), 'needle line 4\n');
  await gitMod.command('git', ['add', '.'], repoDir);
  await gitMod.git(repoDir, 'commit', '-m', 'initial');

  assert.equal(existsSync(hookMarker), false, 'Git hook must never execute');

  const top = await gitMod.command('git', ['rev-parse', '--show-toplevel'], repoDir);
  assert.equal(top, repoDir, 'GIT_DIR / GIT_WORK_TREE must be stripped by command("git", ...)');

  await assert.rejects(
   () => gitProc.gitOutput(repoDir, ['show', 'main:a.txt'], 10),
   (err: any) => err instanceof gitProc.GitCommandError && err.code === null && /size limit/.test(err.message)
  );

  const project = store.put('projects', { name: 'Search Project' });
  const imported = await gitMod.importRepository(repoDir, 'SearchRepo', project.id);
  const searchRes = await gitMod.repoSearch(imported, { query: 'needle', ref: 'main', limit: 2 });
  assert.equal(searchRes.count, 2);
  assert.equal(searchRes.truncated, true);

  const commits = await gitMod.repoCommits(imported, 'main', 5);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].message, 'initial');
 } finally {
  if (prevGitDir === undefined) delete process.env.GIT_DIR;
  else process.env.GIT_DIR = prevGitDir;
  if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
  else process.env.GIT_WORK_TREE = prevGitWorkTree;
 }
});

test('dockerExec isolates timeouts/aborts without killing the container and startSandbox fixes root npm-cache ownership', async () => {
 const root = await mkdtemp(join(suiteRoot, 'mock-docker-'));
 const binDir = join(root, 'bin');
 const logFile = join(root, 'docker-calls.log');
 const repoSrc = join(root, 'repo');
 await mkdir(binDir, { recursive: true });

 await gitMod.command('git', ['init', '-b', 'main', repoSrc]);
 await gitMod.git(repoSrc, 'config', 'user.name', 'Test');
 await gitMod.git(repoSrc, 'config', 'user.email', 'test@localhost');
 await writeFile(join(repoSrc, 'index.js'), 'console.log(1);\n');
 await gitMod.git(repoSrc, 'add', '.');
 await gitMod.git(repoSrc, 'commit', '-m', 'init');

 const mockDocker = `#!/bin/sh
printf '%s\\n' "$*" >> '${logFile}'
cmd="$1"
shift
if [ "$cmd" = "exec" ]; then
  has_exec_id=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --env)
        shift
        case "$1" in
          ORCHESTRA_EXEC_ID=*) has_exec_id=1 ;;
        esac
        shift
        ;;
      *)
        break
        ;;
    esac
  done
  # container=$1, shell=$2, flag=$3, script=$4
  if [ "$has_exec_id" = "1" ]; then
    case "$4" in
      *SLOW_CMD*)
        exec sleep 5
        exit 0
        ;;
      *FAST_OK*)
        printf 'alive-after-timeout\\n'
        exit 0
        ;;
    esac
  fi
  exit 0
fi
exit 0
`;
 await writeFile(join(binDir, 'docker'), mockDocker, { mode: 0o755 });
 await chmod(join(binDir, 'docker'), 0o755);

 const prevPath = process.env.PATH;
 const prevGetuid = process.getuid;
 const prevGetgid = process.getgid;
 process.env.PATH = `${binDir}:${prevPath}`;

 try {
  // 1. Timed-out dockerExec must exit 137, run targeted cleanup, never call `docker kill`, and keep container usable.
  const timedOut = await dockerMod.dockerExec('mock-box', 'SLOW_CMD', () => {}, undefined, 0.15);
  assert.equal(timedOut.exitCode, 137);

  let afterOut = '';
  const subsequent = await dockerMod.dockerExec('mock-box', 'FAST_OK', (b) => { afterOut += b.toString(); }, undefined, 5);
  assert.equal(subsequent.exitCode, 0);
  assert.equal(afterOut.trim(), 'alive-after-timeout');

  // 2. AbortSignal (both active and already-aborted) must resolve 137 without `docker kill`.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const aborted = await dockerMod.dockerExec('mock-box', 'SLOW_CMD', () => {}, ac.signal, 10);
  assert.equal(aborted.exitCode, 137);

  const preAborted = new AbortController();
  preAborted.abort();
  const preAbortedRes = await dockerMod.dockerExec('mock-box', 'FAST_OK', () => {}, preAborted.signal, 10);
  assert.equal(preAbortedRes.exitCode, 137);

  const logLines = (await readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(logLines.some((line) => line.startsWith('kill ')), false, 'dockerExec must never invoke docker kill');
  assert.ok(logLines.some((line) => line.includes('ORCHESTRA_EXEC_ID=')), 'dockerExec must tag commands with ORCHESTRA_EXEC_ID');
  assert.ok(logLines.some((line) => line.startsWith('exec mock-box bash -c ') && line.includes('ORCHESTRA_EXEC_ID=$1')), 'timeout/abort must invoke targeted exec cleanup');

  // 3. Running as root (uid 0) maps container user to 1000:1000 and aligns npm-cache ownership to 1000:1000.
  const realUid = prevGetuid?.();
  if (realUid === 0 || realUid === 1000) {
   process.getuid = () => 0;
   process.getgid = () => 0;
   await dockerMod.startSandbox('mock-root-cache', repoSrc, 'node:24-bookworm', false, { cacheKey: 'root-cache-test' });
   const updatedLog = (await readFile(logFile, 'utf8')).trim().split('\n');
   const runLine = updatedLog.find((line) => line.startsWith('run -d --name mock-root-cache'));
   assert.ok(runLine && runLine.includes('--user 1000:1000'), 'root host must run container as 1000:1000');
   const cacheDir = join(store.dataDir, 'npm-cache', 'root-cache-test');
   const st = await stat(cacheDir);
   assert.equal(st.uid, 1000);
   assert.equal(st.gid, 1000);
   assert.equal(st.mode & 0o777, 0o700);
  }
 } finally {
  process.env.PATH = prevPath;
  process.getuid = prevGetuid;
  process.getgid = prevGetgid;
 }
});

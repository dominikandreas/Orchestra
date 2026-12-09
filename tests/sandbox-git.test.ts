import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

let suiteRoot = '';
let store: typeof import('../src/server/store.js');
let gitMod: typeof import('../src/server/git.js');
let gitProc: typeof import('../src/server/git-process.js');
let dockerMod: typeof import('../src/server/docker.js');
let appMod: typeof import('../src/server/app.js');

beforeAll(async () => {
 ({ root: suiteRoot } = await createTempRoot('orchestra-sandbox-git-'));
 store = await import('../src/server/store.js');
 gitMod = await import('../src/server/git.js');
 gitProc = await import('../src/server/git-process.js');
 dockerMod = await import('../src/server/docker.js');
 appMod = await import('../src/server/app.js');
});

afterAll(async () => {
 await cleanupTempRoot(suiteRoot, store?.db);
});

test.if(process.env.ORCHESTRA_DOCKER_TEST === '1')('Docker hides linked and non-linked Git metadata', async () => {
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
  await dockerMod.startSandbox(name, path, 'oven/bun:1.4.5-debian', true);
  let out = '';
  assert.equal((await dockerMod.dockerExec(name, 'cat .git; test ! -e /orchestra-git', (b) => { out += b; })).exitCode, 0);
  assert.notEqual((await dockerMod.dockerExec(name, 'git rev-parse HEAD', () => {})).exitCode, 0);
  assert.doesNotMatch(out, /common-secret|worktree-secret|worktrees\//);
  await dockerMod.stopSandbox(name);
  await writeFile(join(source, '.git', 'legacy-credentials'), 'nonlinked-secret');
  await dockerMod.startSandbox(name, source, 'oven/bun:1.4.5-debian', true);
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

test('dockerExec isolates timeouts/aborts without killing the container and startSandbox fixes root cache ownership', async () => {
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
if [ "$cmd" = "inspect" ]; then printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}'; fi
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
   await dockerMod.startSandbox('mock-root-cache', repoSrc, 'oven/bun:1.4.5-debian', false, { cacheKey: 'root-cache-test' });
   const updatedLog = (await readFile(logFile, 'utf8')).trim().split('\n');
   const runLine = updatedLog.find((line) => line.startsWith('run -d --name mock-root-cache'));
   assert.ok(runLine && runLine.includes('--user 1000:1000'), 'root host must run container as 1000:1000');
   for (const cacheName of ['bun-cache', 'npm-cache']) {
    const cacheDir = join(store.dataDir, cacheName, 'root-cache-test');
    const st = await stat(cacheDir);
    assert.equal(st.uid, 1000);
    assert.equal(st.gid, 1000);
    assert.equal(st.mode & 0o777, 0o700);
   }
  }
 } finally {
  process.env.PATH = prevPath;
  process.getuid = prevGetuid;
  process.getgid = prevGetgid;
 }
});


async function withMockDocker<T>(script: string, fn: (logFile: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(suiteRoot, 'mask-docker-'));
  const binDir = join(root, 'bin');
  const logFile = join(root, 'docker.log');
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, 'docker'), `#!/bin/sh\n${script.replaceAll('$LOG', `'${logFile}'`)}`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}:${prevPath}`;
  try { return await fn(logFile, root); } finally { process.env.PATH = prevPath; }
}
const logLines = async (f: string) => existsSync(f) ? (await readFile(f, 'utf8')).trim().split('\n').filter(Boolean) : [];

test('startSandbox always masks /workspace/.git (dir, file, missing) and rejects symlinks without touching host metadata', async () => {
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG\nif [ "$1" = "inspect" ]; then\n case "$4" in\n  mask-file*) printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}' ;;\n  *) printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}' ;;\n esac\nfi\nexit 0\n`, async (log, root) => {
    const dirRepo = join(root, 'dir-repo');
    await mkdir(join(dirRepo, '.git'), { recursive: true });
    await writeFile(join(dirRepo, '.git', 'config'), 'https://user:token@example.com/x.git');

    const fileRepo = join(root, 'file-repo');
    await mkdir(fileRepo, { recursive: true });
    await writeFile(join(fileRepo, '.git'), 'gitdir: /somewhere/bare/worktrees/w1\n');

    const bareRepo = join(root, 'bare-repo');
    await mkdir(bareRepo, { recursive: true });

    const linkRepo = join(root, 'link-repo');
    await mkdir(linkRepo, { recursive: true });
    await symlink(join(dirRepo, '.git'), join(linkRepo, '.git'));
    const danglingRepo = join(root, 'dangling-repo');
    await mkdir(danglingRepo, { recursive: true });
    await symlink('/nonexistent/host/.git', join(danglingRepo, '.git'));

    for (const readOnly of [true, false]) {
      await dockerMod.startSandbox('mask-dir', dirRepo, 'oven/bun:1.4.5-debian', readOnly);
      await dockerMod.startSandbox('mask-file', fileRepo, 'oven/bun:1.4.5-debian', readOnly);
      await dockerMod.startSandbox('mask-missing', bareRepo, 'oven/bun:1.4.5-debian', readOnly);
    }
    const runs = (await logLines(log)).filter((l) => l.startsWith('run '));
    assert.equal(runs.length, 6);
    const kinds = { dir: 0, file: 0, missing: 0 };
    for (const line of runs) {
      assert.ok(!line.includes('/orchestra-git'), 'no bare-repo/common-dir mount may exist in the sandbox');
      assert.doesNotMatch(line, /source=[^, ]*\/\.git(,| )/, 'host .git path must never be a mount source');
      const masks = line.match(/target=\/workspace\/\.git|--tmpfs \/workspace\/\.git/g) || [];
      assert.equal(masks.length, 1, 'exactly one .git mask per sandbox');
      assert.ok(line.includes('--init'), 'sandbox must run with --init to reap zombies');
      assert.ok(line.includes('--pids-limit=1024'), 'sandbox must allow 1024 pids for parallel bun forks');
      assert.ok(line.includes('--memory=4g'), 'sandbox must allow 4g memory');
      assert.ok(line.includes('--cpus=2'), 'sandbox must keep --cpus=2');
      if (line.includes('--name mask-dir ')) { kinds.dir++; assert.match(line, /--tmpfs \/workspace\/\.git:ro,noexec,nosuid,nodev/); }
      if (line.includes('--name mask-file ')) { kinds.file++; assert.match(line, /type=bind,source=\/dev\/null,target=\/workspace\/\.git,readonly/); }
      if (line.includes('--name mask-missing ')) { kinds.missing++; assert.match(line, /--tmpfs \/workspace\/\.git:ro,noexec,nosuid,nodev/); }
    }
    assert.deepEqual(kinds, { dir: 2, file: 2, missing: 2 });
    // Every start is followed by a host-side proof against the container's actual
    // mount table; no command is executed inside the container itself.
    const verifies = (await logLines(log)).filter((l) => l.startsWith('inspect --format {"Mounts":{{json .Mounts}},"HostConfig":{{json .HostConfig}}') && l.includes(' mask-'));
    assert.equal(verifies.length, 6);
    assert.ok(!(await logLines(log)).some((l) => l.startsWith('exec ')), 'sandbox startup must not exec inside the container');

    // Host metadata is unchanged; under mock docker a missing .git stays missing
    // (on a real writable bind mount, runc creates at most an empty .git mountpoint dir).
    assert.equal(await readFile(join(dirRepo, '.git', 'config'), 'utf8'), 'https://user:token@example.com/x.git');
    assert.equal(await readFile(join(fileRepo, '.git'), 'utf8'), 'gitdir: /somewhere/bare/worktrees/w1\n');
    await assert.rejects(lstat(join(bareRepo, '.git')), /ENOENT/);

    // Symlinked .git (valid or dangling) fails closed before docker is invoked.
    const before = (await logLines(log)).length;
    for (const repo of [linkRepo, danglingRepo]) {
      await assert.rejects(dockerMod.startSandbox('mask-link', repo, 'oven/bun:1.4.5-debian'), /Unsupported sandbox Git metadata/);
    }
    assert.equal((await logLines(log)).length, before);
    assert.equal(await readlink(join(linkRepo, '.git')), join(dirRepo, '.git'));
    assert.equal(await readlink(join(danglingRepo, '.git')), '/nonexistent/host/.git');

    // Mount-option injection through the path is rejected.
    const comma = join(root, 'evil,readonly=false');
    await mkdir(join(comma, '.git'), { recursive: true });
    await assert.rejects(dockerMod.startSandbox('mask-comma', comma, 'oven/bun:1.4.5-debian'), /Unsupported characters/);
  });
});

test('startSandbox verifies the mask against container mounts and tears the container down when verification fails', async () => {
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG\nif [ "$1" = "inspect" ]; then printf '{"Mounts":[],"Tmpfs":null,"Pid":0,"Running":true}'; fi\nexit 0\n`, async (log, root) => {
    const repo = join(root, 'repo');
    await mkdir(join(repo, '.git'), { recursive: true });
    await assert.rejects(dockerMod.startSandbox('mask-bad', repo, 'oven/bun:1.4.5-debian', true), /mask verification failed/);
    assert.ok((await logLines(log)).includes('rm -f mask-bad'), 'unverified container must be removed');
  });
});

test('startSandbox serializes per worktree path and per container name', async () => {
  // `run` records begin/end around a short sleep so interleaving would be visible.
  const script = `if [ "$1" = run ]; then\n n="$4"\n echo "begin $n" >> $LOG\n sleep 0.2\n echo "end $n" >> $LOG\nfi\nif [ "$1" = "inspect" ]; then printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}'; fi
exit 0\n`;
  await withMockDocker(script, async (log, root) => {
    const a = join(root, 'a'); const b = join(root, 'b');
    await mkdir(join(a, '.git'), { recursive: true });
    await mkdir(join(b, '.git'), { recursive: true });
    const aLink = join(root, 'a-link');
    await symlink(a, aLink);

    // Same canonical path (one via a symlinked alias), different container names.
    await Promise.all([
      dockerMod.startSandbox('ser-1', a, 'oven/bun:1.4.5-debian', true),
      dockerMod.startSandbox('ser-2', aLink, 'oven/bun:1.4.5-debian', true),
      dockerMod.startSandbox('ser-3', a, 'oven/bun:1.4.5-debian', true)
    ]);
    let lines = await logLines(log);
    assert.equal(lines.length, 6);
    for (let i = 0; i < lines.length; i += 2) {
      assert.match(lines[i], /^begin ser-\d$/);
      assert.equal(lines[i + 1], lines[i].replace('begin', 'end'), 'create calls on one worktree must not interleave');
    }

    // Same container name, different paths.
    await rm(log);
    await Promise.all([
      dockerMod.startSandbox('same-name', a, 'oven/bun:1.4.5-debian', true),
      dockerMod.startSandbox('same-name', b, 'oven/bun:1.4.5-debian', true)
    ]);
    lines = await logLines(log);
    assert.deepEqual(lines, ['begin same-name', 'end same-name', 'begin same-name', 'end same-name']);

    // Independent worktrees and names still run concurrently.
    await rm(log);
    await Promise.all([
      dockerMod.startSandbox('par-a', a, 'oven/bun:1.4.5-debian', true),
      dockerMod.startSandbox('par-b', b, 'oven/bun:1.4.5-debian', true)
    ]);
    lines = await logLines(log);
    assert.deepEqual(lines.slice(0, 2).sort(), ['begin par-a', 'begin par-b']);

    // A failure releases the lock for later callers.
    await assert.rejects(dockerMod.startSandbox('ser-x', join(root, 'does-not-exist'), 'oven/bun:1.4.5-debian'));
    await dockerMod.startSandbox('ser-4', a, 'oven/bun:1.4.5-debian', true);
  });
});

test('defaultSandboxImage honours ORCHESTRA_SANDBOX_IMAGE, then RELAY_SANDBOX_IMAGE, then oven/bun:1.4.5-debian', async () => {
  const { defaultSandboxImage } = await import('../src/server/sandbox-image.js');
  const prev = { o: process.env.ORCHESTRA_SANDBOX_IMAGE, r: process.env.RELAY_SANDBOX_IMAGE };
  try {
    delete process.env.ORCHESTRA_SANDBOX_IMAGE; delete process.env.RELAY_SANDBOX_IMAGE;
    assert.equal(defaultSandboxImage(), 'oven/bun:1.4.5-debian');
    process.env.RELAY_SANDBOX_IMAGE = 'legacy:1';
    assert.equal(defaultSandboxImage(), 'legacy:1');
    process.env.ORCHESTRA_SANDBOX_IMAGE = 'orchestra-sandbox:bun-chrome';
    assert.equal(defaultSandboxImage(), 'orchestra-sandbox:bun-chrome');
  } finally {
    for (const [k, v] of [['ORCHESTRA_SANDBOX_IMAGE', prev.o], ['RELAY_SANDBOX_IMAGE', prev.r]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('verifyGitMaskMounts validates HostConfig.Tmpfs exact options, Mounts, Running, and mountinfo', async () => {
  const ws = '/tmp/example-ws';
  const validTmpfsInspect = JSON.stringify({
    Mounts: [{ Type: 'bind', Source: ws, Destination: '/workspace', RW: true }],
    Tmpfs: { '/workspace/.git': 'ro,noexec,nosuid,nodev' },
    Pid: 0,
    Running: true
  });
  const validFileInspect = JSON.stringify({
    Mounts: [
      { Type: 'bind', Source: ws, Destination: '/workspace', RW: true },
      { Type: 'bind', Source: '/dev/null', Destination: '/workspace/.git', Mode: '', RW: false }
    ],
    Tmpfs: null,
    Pid: 0,
    Running: true
  });
  const validTmpfsMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /workspace/.git ro,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw'
  ].join('\n');
  const validFileMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:5 /null /workspace/.git ro,nosuid,relatime - devtmpfs udev rw'
  ].join('\n');

  const validHostConfigTmpfsInspect = JSON.stringify({
    Mounts: [{ Type: 'bind', Source: ws, Destination: '/workspace', RW: true }],
    HostConfig: { Tmpfs: { '/workspace/.git': 'ro,noexec,nosuid,nodev' } },
    Pid: 0,
    Running: true
  });
  const validHostConfigFileInspect = JSON.stringify({
    Mounts: [
      { Type: 'bind', Source: ws, Destination: '/workspace', RW: true },
      { Type: 'bind', Source: '/dev/null', Destination: '/workspace/.git', Mode: '', RW: false }
    ],
    HostConfig: { NetworkMode: 'none' },
    Pid: 0,
    Running: true
  });

  dockerMod.verifyGitMaskMounts(validTmpfsInspect, ws, { expectedKind: 'tmpfs', mountinfo: validTmpfsMountinfo });
  dockerMod.verifyGitMaskMounts(validFileInspect, ws, { expectedKind: 'file', mountinfo: validFileMountinfo });
  dockerMod.verifyGitMaskMounts(validHostConfigTmpfsInspect, ws, { expectedKind: 'tmpfs', mountinfo: validTmpfsMountinfo });
  dockerMod.verifyGitMaskMounts(validHostConfigFileInspect, ws, { expectedKind: 'file', mountinfo: validFileMountinfo });
  assert.throws(() => dockerMod.verifyGitMaskMounts(validHostConfigTmpfsInspect, ws, { expectedKind: 'file' }), /mask verification failed/);
  assert.throws(() => dockerMod.verifyGitMaskMounts(validHostConfigFileInspect, ws, { expectedKind: 'tmpfs' }), /mask verification failed/);
  for (const badHostConfig of [
    { HostConfig: { Tmpfs: 'ro,noexec,nosuid,nodev' } },
    { HostConfig: { Tmpfs: [] } },
    { HostConfig: { Tmpfs: { '/workspace/.git': 'ro' } } },
    { HostConfig: 'invalid' }
  ]) {
    const badInspect = JSON.stringify({ Mounts: [], ...badHostConfig, Running: true });
    assert.throws(() => dockerMod.verifyGitMaskMounts(badInspect, ws, { expectedKind: 'tmpfs' }), /mask verification failed/);
  }

  // Incomplete or writable tmpfs options must fail closed.
  for (const badOpts of ['ro', 'ro,nosuid,nodev', 'rw,noexec,nosuid,nodev', 'ro,rw,noexec,nosuid,nodev', '']) {
    const badInspect = JSON.stringify({ Mounts: [], Tmpfs: { '/workspace/.git': badOpts }, Running: true });
    assert.throws(() => dockerMod.verifyGitMaskMounts(badInspect, ws, { expectedKind: 'tmpfs' }), /mask verification failed/);
  }

  // Kind mismatch (tmpfs reported when file expected, or bind reported when tmpfs expected) must fail closed.
  assert.throws(() => dockerMod.verifyGitMaskMounts(validTmpfsInspect, ws, { expectedKind: 'file' }), /mask verification failed/);
  assert.throws(() => dockerMod.verifyGitMaskMounts(validFileInspect, ws, { expectedKind: 'tmpfs' }), /mask verification failed/);

  // Non-running container must fail closed.
  assert.throws(
    () => dockerMod.verifyGitMaskMounts(JSON.stringify({ Mounts: [], Tmpfs: { '/workspace/.git': 'ro,noexec,nosuid,nodev' }, Running: false }), ws, { expectedKind: 'tmpfs' }),
    /not running/
  );

  // TOCTOU symlink-swap simulation in mountinfo: runc followed a symlink to /tmp/hold/real instead of /workspace/.git.
  const symlinkFollowedMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /tmp/hold/real ro,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw'
  ].join('\n');
  assert.throws(
    () => dockerMod.verifyGitMaskMounts(validTmpfsInspect, ws, { expectedKind: 'tmpfs', mountinfo: symlinkFollowedMountinfo }),
    /not mounted in container/
  );
  assert.throws(
    () => dockerMod.verifyGitMaskMounts(validFileInspect, ws, { expectedKind: 'file', mountinfo: symlinkFollowedMountinfo }),
    /not mounted in container/
  );

  // Writable or missing-noexec mountinfo must fail closed.
  const rwMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /workspace/.git rw,nosuid,nodev,noexec - tmpfs tmpfs rw'
  ].join('\n');
  assert.throws(() => dockerMod.verifyGitMaskMountinfo(rwMountinfo, 'tmpfs'), /not read-only/);

  const execMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /workspace/.git ro,nosuid,nodev - tmpfs tmpfs rw'
  ].join('\n');
  assert.throws(() => dockerMod.verifyGitMaskMountinfo(execMountinfo, 'tmpfs'), /options invalid/);
});

test('verifyContainerProcMountinfo verifies container identity via cgroup and handles PID namespace and exit edge cases', async () => {
  const procRoot = await mkdtemp(join(suiteRoot, 'proc-root-'));
  const containerId = 'a'.repeat(64);
  const pid = 4242;
  const pidDir = join(procRoot, String(pid));
  await mkdir(pidDir, { recursive: true });

  const validTmpfsMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /workspace/.git ro,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw'
  ].join('\n');
  const swappedMountinfo = [
    '10 1 8:1 /tmp/example-ws /workspace rw,relatime - ext4 /dev/sda1 rw',
    '11 10 0:50 / /tmp/hold/real ro,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw'
  ].join('\n');

  // 1. Matching cgroup + valid mountinfo passes without touching live /proc.
  await writeFile(join(pidDir, 'cgroup'), `0::/docker/${containerId}\n`);
  await writeFile(join(pidDir, 'mountinfo'), validTmpfsMountinfo);
  await dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: pid }, 'tmpfs', {
    procRoot,
    inspectState: async () => ({ running: true, pid })
  });

  // 2. Matching cgroup + symlink-swapped mountinfo fails closed.
  await writeFile(join(pidDir, 'mountinfo'), swappedMountinfo);
  await assert.rejects(
    dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: pid }, 'tmpfs', {
      procRoot,
      inspectState: async () => ({ running: true, pid })
    }),
    /not mounted in container/
  );

  // 3. PID namespace mismatch (unrelated local cgroup) while container is running avoids false failure.
  await writeFile(join(pidDir, 'cgroup'), '0::/user.slice/unrelated-local-process.service\n');
  await dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: pid }, 'tmpfs', {
    procRoot,
    inspectState: async () => ({ running: true, pid })
  });

  // 4. Container exited (ENOENT or PID reuse with non-matching cgroup) fails closed.
  await assert.rejects(
    dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: pid }, 'tmpfs', {
      procRoot,
      inspectState: async () => ({ running: false, pid: 0 })
    }),
    /container exited during verification/
  );
  await assert.rejects(
    dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: 99999999 }, 'tmpfs', {
      procRoot,
      inspectState: async () => ({ running: false, pid: 0 })
    }),
    /container exited during verification/
  );

  // 5. EACCES on mountinfo after confirming container identity in cgroup fails closed (non-root).
  if (process.getuid?.() !== 0) {
    await writeFile(join(pidDir, 'cgroup'), `0::/docker/${containerId}\n`);
    await chmod(join(pidDir, 'mountinfo'), 0o000);
    try {
      await assert.rejects(
        dockerMod.verifyContainerProcMountinfo('box', { Id: containerId, Pid: pid }, 'tmpfs', {
          procRoot,
          inspectState: async () => ({ running: true, pid })
        }),
        /permission denied/
      );
    } finally {
      await chmod(join(pidDir, 'mountinfo'), 0o644);
    }
  }
});

test('startSandbox fails closed and cleans up on TOCTOU symlink-swap or failed docker run', async () => {
  // 1. Container exiting during verification (Pid present in initial inspect, ENOENT in /proc, Running=false on re-inspect) fails closed and removes container.
  const scriptExitedDuringVerify = `printf '%s\\n' "$*" >> $LOG
if [ "$1" = "run" ]; then
  exit 0
fi
if [ "$1" = "inspect" ]; then
  if [ "$2" = "--format" ] && [ "$3" = "{{.State.Running}} {{.State.Pid}}" ]; then
    printf 'false 0'
  else
    printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":99999999,"Running":true,"Id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
  fi
fi
exit 0
`;
  if (existsSync('/proc/self/mountinfo')) {
    await withMockDocker(scriptExitedDuringVerify, async (log, root) => {
      const repo = join(root, 'repo-exit');
      await mkdir(join(repo, '.git'), { recursive: true });
      await assert.rejects(
        dockerMod.startSandbox('mask-exit', repo, 'oven/bun:1.4.5-debian', true),
        /container exited during verification/
      );
      assert.ok((await logLines(log)).includes('rm -f mask-exit'), 'container must be removed when verification detects exit');
    });
  }

  // 2. Host .git swapped to another inode/symlink and left swapped is caught even without /proc/<pid>/mountinfo.
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG
if [ "$1" = "run" ]; then
  mv "$SWAP_GIT" "$SWAP_HOLD" && ln -s "$SWAP_HOLD" "$SWAP_GIT"
fi
if [ "$1" = "inspect" ]; then printf '{"Mounts":[],"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"},"Pid":0,"Running":true}'; fi
exit 0
`, async (log, root) => {
    const repo = join(root, 'repo-left-link');
    const hold = join(root, 'held-git');
    await mkdir(join(repo, '.git'), { recursive: true });
    process.env.SWAP_GIT = join(repo, '.git');
    process.env.SWAP_HOLD = hold;
    try {
      await assert.rejects(
        dockerMod.startSandbox('mask-link-swap', repo, 'oven/bun:1.4.5-debian', true),
        /mask verification failed.*symlink/
      );
      assert.ok((await logLines(log)).includes('rm -f mask-link-swap'));
    } finally {
      delete process.env.SWAP_GIT;
      delete process.env.SWAP_HOLD;
    }
  });

  // 3. Host .git swapped to a different directory inode (file->dir) is caught.
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG
if [ "$1" = "run" ]; then
  rm -rf "$SWAP_GIT" && mkdir -p "$SWAP_GIT"
fi
if [ "$1" = "inspect" ]; then printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}'; fi
exit 0
`, async (log, root) => {
    const repo = join(root, 'repo-file-to-dir');
    await mkdir(repo, { recursive: true });
    await writeFile(join(repo, '.git'), 'gitdir: /somewhere\n');
    process.env.SWAP_GIT = join(repo, '.git');
    try {
      await assert.rejects(
        dockerMod.startSandbox('mask-file-swap', repo, 'oven/bun:1.4.5-debian', true),
        /mask verification failed/
      );
      assert.ok((await logLines(log)).includes('rm -f mask-file-swap'));
    } finally {
      delete process.env.SWAP_GIT;
    }
  });

  // 4. Failed docker run still invokes stopSandbox to clean up any Created container.
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG
if [ "$1" = "run" ]; then exit 125; fi
exit 0
`, async (log, root) => {
    const repo = join(root, 'repo-fail-run');
    await mkdir(join(repo, '.git'), { recursive: true });
    await assert.rejects(dockerMod.startSandbox('mask-run-fail', repo, 'oven/bun:1.4.5-debian', true));
    assert.ok((await logLines(log)).includes('rm -f mask-run-fail'), 'failed docker run must clean up any created container');
  });
});

test('startSandbox accepts real-Docker HostConfig inspect output with and without Tmpfs key', async () => {
  await withMockDocker(`printf '%s\\n' "$*" >> $LOG
if [ "$1" = "inspect" ]; then
 case "$4" in
  hc-file) printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"HostConfig":{"NetworkMode":"none"},"Pid":0,"Running":true,"Id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}' ;;
  *) printf '{"Mounts":[],"HostConfig":{"Tmpfs":{"/workspace/.git":"ro,noexec,nosuid,nodev"}},"Pid":0,"Running":true,"Id":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}' ;;
 esac
fi
exit 0
`, async (log, root) => {
    const fileRepo = join(root, 'hc-file-repo');
    await mkdir(fileRepo, { recursive: true });
    await writeFile(join(fileRepo, '.git'), 'gitdir: /somewhere/bare/worktrees/w1\n');

    const dirRepo = join(root, 'hc-dir-repo');
    await mkdir(join(dirRepo, '.git'), { recursive: true });

    await dockerMod.startSandbox('hc-file', fileRepo, 'oven/bun:1.4.5-debian', true);
    await dockerMod.startSandbox('hc-dir', dirRepo, 'oven/bun:1.4.5-debian', true);

    const inspects = (await logLines(log)).filter((l) => l.startsWith('inspect --format '));
    assert.equal(inspects.length, 2);
    for (const line of inspects) {
      assert.ok(!line.includes('.HostConfig.Tmpfs'), 'inspect template must not index .HostConfig.Tmpfs directly');
      assert.ok(line.includes('"HostConfig":{{json .HostConfig}}'));
    }
  });
});

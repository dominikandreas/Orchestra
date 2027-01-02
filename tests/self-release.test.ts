import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm, mkdir, chmod, symlink, readdir, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-self-release-');
const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const self = await import('../src/server/self.js');

afterAll(async () => {
  await cleanupTempRoot(root, s.db);
});

async function initGitRepo(dir: string, files: Record<string, string>) {
  await mkdir(dir, { recursive: true });
  await g.command('git', ['init', '-b', 'main', dir]);
  await g.git(dir, 'config', 'user.name', 'Test');
  await g.git(dir, 'config', 'user.email', 'test@localhost');
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content);
  }
  await g.git(dir, 'add', '.');
  await g.git(dir, 'commit', '-m', 'init');
  return g.git(dir, 'rev-parse', 'HEAD');
}

async function linkNodeModulesWithLock(targetDir: string, lockContent: string) {
  await writeFile(join(targetDir, 'bun.lock'), lockContent);
  const nm = join(targetDir, 'node_modules');
  await mkdir(nm, { recursive: true });
  const hostNm = join(process.cwd(), 'node_modules');
  if (existsSync(hostNm)) {
    for (const entry of await readdir(hostNm)) {
      await symlink(join(hostNm, entry), join(nm, entry));
    }
  }
}

function runLaunch(launchRoot: string, dataDir: string, extraEnv: Record<string, string> = {}) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [join(launchRoot, 'scripts', 'launch.mjs')], {
      cwd: launchRoot,
      env: { ...process.env, RELAY_DATA_DIR: dataDir, ORCHESTRA_DATA_DIR: dataDir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout?.on('data', (b) => { output += b.toString(); });
    child.stderr?.on('data', (b) => { output += b.toString(); });
    child.on('close', (code, signal) => resolve({ code, signal, output }));
  });
}

test('activation rejects missing SHA evidence, changed source, and non-admins', async () => {
  const path = join(root, 'release');
  const sha = await initGitRepo(path, { file: 'base' });
  const owner = s.put('users', { role: 'owner' });
  const viewer = s.put('users', { role: 'viewer' });
  const d = s.put('releases', { path, sha, status: 'ready' });
  await assert.rejects(() => self.activateDeployment(d.id, owner.id), /evidence/);
  s.put('releases', { id: d.id, evidenceSha: sha });
  await assert.rejects(() => self.activateDeployment(d.id, viewer.id), /administrator/);
  await writeFile(join(path, 'file'), 'changed');
  await assert.rejects(() => self.activateDeployment(d.id, owner.id), /source changed/);
  await writeFile(join(path, 'file'), 'base');
  await mkdir(join(path, 'dist'));
  await writeFile(join(path, 'dist', 'index.html'), 'built');
  s.put('releases', { id: d.id, artifactDigest: await self.releaseFingerprint(path) });
  await writeFile(join(path, 'dist', 'index.html'), 'tampered');
  await assert.rejects(() => self.activateDeployment(d.id, owner.id), /artifacts changed/);
  assert.equal(s.get('releases', d.id)?.status, 'ready');
});

test('git helpers isolate inherited repository environment', async () => {
  const prior = process.env.GIT_DIR;
  process.env.GIT_DIR = '/missing-host-git-dir';
  try {
    const result = await g.command('git', ['--version']);
    assert.match(result, /git version/);
    await assert.rejects(() => g.git(root, 'rev-parse', 'HEAD'), (e) => !String(e).includes('/missing-host-git-dir'));
  } finally {
    if (prior === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prior;
  }
});

test('runDockerVerification preserves adminActions.log and redacts secrets on pass and failure', async () => {
  const repoDir = join(root, 'verify-repo');
  const shaPass = await initGitRepo(repoDir, {
    'package.json': '{"name":"verify-fixture","type":"module"}\n',
    'tests/pass.test.ts': [
      "import { test } from 'bun:test';",
      "import assert from 'node:assert/strict';",
      "test('logs output', () => { console.log('VERIFY_PASS_MARKER secret=super-secret-verify-token'); assert.ok(true); });"
    ].join('\n')
  });
  await writeFile(join(repoDir, 'tests', 'fail.test.ts'), [
    "import { test } from 'bun:test';",
    "import assert from 'node:assert/strict';",
    "test('logs failure', () => { console.error('VERIFY_FAIL_MARKER'); assert.fail('boom'); });"
  ].join('\n'));
  await g.git(repoDir, 'add', '.');
  await g.git(repoDir, 'commit', '-m', 'add fail test');
  const shaFail = await g.git(repoDir, 'rev-parse', 'HEAD');

  const proj = s.put('projects', { name: 'Self verify' });
  const imported = await g.importRepository(repoDir, 'verify-self', proj.id);
  const selfRepo = s.put('repos', { id: imported.id, self: true });
  const conn = s.put('connections', { secret: s.encrypt({ type: 'api_key', key: 'super-secret-verify-token' }) });
  const actPass = s.put('adminActions', { status: 'running', log: '' });
  const actFail = s.put('adminActions', { status: 'running', log: '' });

  try {
    const passRes = await self.runDockerVerification(actPass.id, {
      sha: shaPass,
      suite: 'all',
      testFiles: ['tests/pass.test.ts'],
      timeout: 30
    });
    assert.equal(passRes.ok, true);
    const passLog = s.get('adminActions', actPass.id)!.log;
    assert.match(passLog, /VERIFY_PASS_MARKER/);
    assert.match(passLog, /\[REDACTED\]/);
    assert.ok(!passLog.includes('super-secret-verify-token'));

    await assert.rejects(
      () => self.runDockerVerification(actFail.id, {
        sha: shaFail,
        suite: 'all',
        testFiles: ['tests/fail.test.ts'],
        timeout: 30
      }),
      /exited/
    );
    const failLog = s.get('adminActions', actFail.id)!.log;
    assert.match(failLog, /VERIFY_FAIL_MARKER/);
  } finally {
    s.del('connections', conn.id);
    s.del('repos', selfRepo.id);
  }
});

test('restartApp restarts service without running build', async () => {
  const owner = s.put('users', { role: 'owner' });
  const calls: Array<{ exe: string; args: string[]; cwd?: string }> = [];
  const res = await self.restartApp(owner.id, {
    canRestart: () => true,
    run: async (exe: string, args: string[], cwd?: string) => {
      calls.push({ exe, args, cwd });
      return '';
    }
  });
  assert.equal(res.ok, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, 'systemctl');
  assert.deepEqual(calls[0].args, ['--user', 'restart', 'orchestra-workspace.service']);
  assert.ok(!calls.some((c) => c.exe === 'bun' || c.exe === 'npm' || c.args.includes('build')));
});

test('fast releaseFingerprint skips unrelated node_modules, detects lockfile changes, and avoids double hashing', async () => {
  const fpDir = join(root, 'fp-check');
  await mkdir(join(fpDir, 'src'), { recursive: true });
  await mkdir(join(fpDir, 'scripts'), { recursive: true });
  await mkdir(join(fpDir, 'dist'), { recursive: true });
  await mkdir(join(fpDir, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(fpDir, 'node_modules', 'trap'), { recursive: true });
  await writeFile(join(fpDir, 'src', 'a.ts'), 'export const a = 1;');
  await writeFile(join(fpDir, 'scripts', 's.mjs'), '// s');
  await writeFile(join(fpDir, 'dist', 'bundle.js'), '// d');
  await writeFile(join(fpDir, 'package.json'), '{"name":"fp"}\n');
  await writeFile(join(fpDir, 'bun.lock'), '{"lockfileVersion":1}\n');
  await writeFile(join(fpDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;');
  const trapFile = join(fpDir, 'node_modules', 'trap', 'unreadable');
  await writeFile(trapFile, 'secret');
  await chmod(trapFile, 0o000);

  try {
    const d1 = await self.releaseFingerprint(fpDir);
    await writeFile(join(fpDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 2;');
    assert.equal(await self.releaseFingerprint(fpDir), d1);

    await writeFile(join(fpDir, 'bun.lock'), '{"lockfileVersion":1,"packages":{"x":[]}}\n');
    assert.notEqual(await self.releaseFingerprint(fpDir), d1);
  } finally {
    await chmod(trapFile, 0o644);
  }

  // Consecutive activateDeployment reuses stored v2 artifactDigest without re-hashing previousPath
  const owner = s.put('users', { role: 'owner' });
  const r1Dir = join(root, 'rel-one');
  const r2Dir = join(root, 'rel-two');
  const sha1 = await initGitRepo(r1Dir, { 'src/index.ts': 'export const v = 1;' });
  const sha2 = await initGitRepo(r2Dir, { 'src/index.ts': 'export const v = 2;' });
  await mkdir(join(r1Dir, 'dist'), { recursive: true });
  await writeFile(join(r1Dir, 'dist', 'app.js'), 'v1');
  await mkdir(join(r2Dir, 'dist'), { recursive: true });
  await writeFile(join(r2Dir, 'dist', 'app.js'), 'v2');

  const d1 = s.put('releases', {
    path: r1Dir, sha: sha1, evidenceSha: sha1, status: 'ready',
    artifactDigest: await self.releaseFingerprint(r1Dir)
  });
  const d2 = s.put('releases', {
    path: r2Dir, sha: sha2, evidenceSha: sha2, status: 'ready',
    artifactDigest: await self.releaseFingerprint(r2Dir)
  });

  await self.activateDeployment(d1.id, owner.id);
  assert.equal(s.get('releases', d1.id)?.status, 'active');

  // Make r1Dir/dist/app.js unreadable; if activateDeployment(d2) re-hashed previousPath, it would throw EACCES
  const r1DistFile = join(r1Dir, 'dist', 'app.js');
  await chmod(r1DistFile, 0o000);
  try {
    await self.activateDeployment(d2.id, owner.id);
  } finally {
    await chmod(r1DistFile, 0o644);
  }

  assert.equal(s.get('releases', d2.id)?.status, 'active');
  assert.equal(s.get('releases', d1.id)?.status, 'superseded');
  const selAfterActivate = JSON.parse(await readFile(join(s.dataDir, 'active-release.json'), 'utf8'));
  assert.equal(selAfterActivate.deploymentId, d2.id);
  assert.equal(selAfterActivate.previousDeploymentId, d1.id);
  assert.equal(selAfterActivate.fingerprintVersion, 3);

  // Rollback updates active/superseded and swaps deploymentId/previousDeploymentId
  await self.rollbackDeployment(owner.id);
  assert.equal(s.get('releases', d1.id)?.status, 'active');
  assert.equal(s.get('releases', d2.id)?.status, 'superseded');
  const selAfterRollback = JSON.parse(await readFile(join(s.dataDir, 'active-release.json'), 'utf8'));
  assert.equal(selAfterRollback.deploymentId, d1.id);
  assert.equal(selAfterRollback.previousDeploymentId, d2.id);

  // selfStatus reports runningMatchesSelection and reconciles stale active/superseded rows
  const statusMismatch = await self.selfStatus({ summary: true, runningSha: sha1 });
  assert.equal(statusMismatch.runningSha, sha1);
  assert.equal(statusMismatch.runningMatchesSelection, true);

  const statusOtherSha = await self.selfStatus({ summary: true, runningSha: 'f'.repeat(40) });
  assert.equal(statusOtherSha.runningMatchesSelection, false);

  await writeFile(
    join(s.dataDir, 'active-release.json'),
    JSON.stringify({ path: r2Dir, sha: sha2, deploymentId: d2.id, previousDeploymentId: d1.id, fingerprintVersion: 2 })
  );
  const statusMatch = await self.selfStatus({ summary: true, runningSha: sha2 });
  assert.equal(statusMatch.runningMatchesSelection, true);
  assert.equal(s.get('releases', d2.id)?.status, 'active');
  assert.equal(s.get('releases', d1.id)?.status, 'superseded');
  const revBefore = s.storeRevision();
  await self.selfStatus({ summary: true, runningSha: sha2 });
  assert.equal(s.storeRevision(), revBefore);
});

test('scripts/launch.mjs rolls back on signal crash, uses fast fingerprint, writes atomically, and handles corrupt selection', async () => {
  const launchRoot = join(root, 'launch-harness');
  const launchData = join(launchRoot, '.data');
  const marker = join(launchRoot, 'started.txt');
  await mkdir(join(launchRoot, 'scripts'), { recursive: true });
  await mkdir(join(launchRoot, 'src', 'server'), { recursive: true });
  await mkdir(launchData, { recursive: true });
  await cp(join(process.cwd(), 'scripts', 'launch.mjs'), join(launchRoot, 'scripts', 'launch.mjs'));
  await cp(join(process.cwd(), 'scripts', 'check-bun.mjs'), join(launchRoot, 'scripts', 'check-bun.mjs'));
  await mkdir(join(launchRoot, 'scripts', 'release'), { recursive: true });
  await cp(join(process.cwd(), 'scripts', 'release', 'fingerprint.mjs'), join(launchRoot, 'scripts', 'release', 'fingerprint.mjs'));
  await linkNodeModulesWithLock(launchRoot, '{"lockfileVersion":3,"root":true}\n');
  await writeFile(
    join(launchRoot, 'src', 'server', 'index.ts'),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "root-fallback");`
  );

  // Case 1: corrupt active-release.json falls back cleanly to root
  await writeFile(join(launchData, 'active-release.json'), '{corrupt-json');
  const corruptRes = await runLaunch(launchRoot, launchData);
  assert.equal(corruptRes.code, 0, corruptRes.output);
  assert.equal(await readFile(marker, 'utf8'), 'root-fallback');

  // Case 2: missing selected path falls back cleanly to root
  await rm(marker, { force: true });
  await writeFile(join(launchData, 'active-release.json'), JSON.stringify({ path: join(launchRoot, 'missing-path') }));
  const missingRes = await runLaunch(launchRoot, launchData);
  assert.equal(missingRes.code, 0, missingRes.output);
  assert.equal(await readFile(marker, 'utf8'), 'root-fallback');

  // Case 3: signal crash (SIGABRT) triggers rollback to verified previous release with fast fingerprint & atomic write
  const rel1 = join(launchRoot, 'rel-1');
  const rel2 = join(launchRoot, 'rel-2');
  const sha1 = await initGitRepo(rel1, {
    'package.json': '{"name":"rel1","type":"module"}\n',
    'src/server/index.ts': `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "rel1-recovered");`
  });
  const sha2 = await initGitRepo(rel2, {
    'package.json': '{"name":"rel2","type":"module"}\n',
    'src/server/index.ts': 'process.kill(process.pid, "SIGABRT");'
  });
  await linkNodeModulesWithLock(rel1, '{"lockfileVersion":3,"rel":1}\n');
  await linkNodeModulesWithLock(rel2, '{"lockfileVersion":3,"rel":2}\n');
  // Trap inside rel1/node_modules to verify launch.mjs does NOT walk node_modules/
  const trapDir = join(rel1, 'node_modules', '__trap__');
  await mkdir(trapDir, { recursive: true });
  await writeFile(join(trapDir, 'blocked'), 'x');
  await chmod(trapDir, 0o000);

  try {
    const digest1 = await self.releaseFingerprint(rel1);
    const digest2 = await self.releaseFingerprint(rel2);
    await rm(marker, { force: true });
    await writeFile(join(launchData, 'active-release.json'), JSON.stringify({
      path: rel2,
      sha: sha2,
      artifactDigest: digest2,
      previous: rel1,
      previousSha: sha1,
      previousDigest: digest1,
      deploymentId: 'dep-2',
      previousDeploymentId: 'dep-1',
      fingerprintVersion: 3
    }));

    const sigRes = await runLaunch(launchRoot, launchData);
    assert.equal(sigRes.code, 0, sigRes.output);
    assert.equal(await readFile(marker, 'utf8'), 'rel1-recovered');
    assert.match(sigRes.output, /restoring previous version/);

    const updatedSel = JSON.parse(await readFile(join(launchData, 'active-release.json'), 'utf8'));
    assert.equal(updatedSel.path, rel1);
    assert.equal(updatedSel.sha, sha1);
    assert.equal(updatedSel.deploymentId, 'dep-1');
    assert.equal(updatedSel.previousDeploymentId, 'dep-2');
    assert.equal(updatedSel.fingerprintVersion, 3);
    const dataEntries = await readdir(launchData);
    assert.ok(!dataEntries.some((f) => f.includes('.tmp')), `Leftover temp files: ${dataEntries.join(', ')}`);

    // Case 4: signal crash with no valid previous exits non-zero
    await writeFile(join(launchData, 'active-release.json'), JSON.stringify({
      path: rel2,
      sha: sha2,
      artifactDigest: digest2
    }));
    const noPrevRes = await runLaunch(launchRoot, launchData);
    assert.notEqual(noPrevRes.code, 0);
  } finally {
    await chmod(trapDir, 0o755);
  }
});

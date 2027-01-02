import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile, readFile, rename, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { all, get, put, dataDir, audit, admin, redact, type Row } from './store.js';
import { summarizeRelease } from './protocol.js';
import { importRepository, git, createWorktree, command, locked } from './git.js';
import { commitId } from './git-process.js';
import { startSandbox, dockerExec, stopSandbox } from './docker.js';
import { defaultSandboxImage } from './sandbox-image.js';
import {
  FINGERPRINT_VERSION,
  releaseFingerprint as sharedReleaseFingerprint,
  readReleaseMetadata
} from '../../scripts/release/fingerprint.mjs';

const startupSha = git(resolve('.'), 'rev-parse', 'HEAD')
  .catch(() => readReleaseMetadata(resolve('.')).then((m) => m?.sha))
  .catch(() => undefined);

function canRestartHost(): boolean {
  if (process.env.NODE_ENV === 'test') return false;
  if (process.execArgv.includes('--test') || Boolean(process.env.NODE_TEST_CONTEXT) || Boolean(process.env.BUN_TEST)) return false;
  const temp = tmpdir();
  if (resolve(dataDir).startsWith(resolve(temp))) return false;
  const dataDirEnv = process.env.ORCHESTRA_DATA_DIR || process.env.RELAY_DATA_DIR;
  if (dataDirEnv && resolve(dataDirEnv).startsWith(resolve(temp))) return false;
  return true;
}

async function readSelection(selectionPath: string): Promise<Record<string, any> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(selectionPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeSelection(selectionPath: string, payload: Record<string, any>): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${selectionPath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 });
  await rename(tmp, selectionPath);
}

function setActiveRelease(activeId?: string): void {
  for (const r of all('releases')) {
    if (activeId && r.id === activeId) {
      if (r.status !== 'active') put('releases', { id: r.id, status: 'active' });
    } else if (r.status === 'active') {
      put('releases', { id: r.id, status: 'superseded' });
    }
  }
}

export async function registerSelf() {
  const existing = all('repos').find((r) => r.self);
  if (existing) return existing;
  const source = join(dataDir, 'self-source');
  await mkdir(source, { recursive: true });
  for (const file of ['src', 'public', 'tests', 'scripts', 'package.json', 'bun.lock', 'tsconfig.json', 'tsconfig.base.json', 'tsconfig.node.json', 'tsconfig.test.json', 'tsconfig.web.json', 'eslint.config.mjs', 'index.html', '.gitignore', 'README.md']) {
    if (existsSync(resolve(file))) await cp(resolve(file), join(source, file), { recursive: true });
  }
  await command('git', ['init', '-b', 'main', source]);
  await git(source, 'config', 'user.name', 'Orchestra');
  await git(source, 'config', 'user.email', 'orchestra@localhost');
  await git(source, 'add', '.');
  await git(source, 'commit', '-m', 'Orchestra application baseline');
  const project = put('projects', { name: 'Orchestra', description: 'Improve this workspace through reviewed changes.' });
  const repo = await importRepository(source, 'orchestra-workspace', project.id);
  return put('repos', { id: repo.id, self: true, testCommand: 'bun install --frozen-lockfile && bun run test && bun run build', previewCommand: 'bun install --frozen-lockfile && bun run preview -- --host 0.0.0.0', port: 5173 });
}

export async function prepareDeployment(changeId: string, actor: string) {
  const change = get('changes', changeId);
  if (!change || change.status !== 'merged') throw Error('Merge and verify the change request before deploying.');
  const repo = get('repos', change.repoId);
  if (!repo?.self) throw Error('Only changes to the registered Orchestra repository can be deployed.');
  if (all('jobs').some((j) => ['running', 'queued'].includes(j.status))) throw Error('Wait for active jobs to finish or cancel them before updating Orchestra.');
  if (all('releases').some((d) => d.status === 'building')) throw Error('Another update is already building.');
  const deployment = put('releases', { changeId, repoId: repo.id, sha: change.mergedSha, status: 'building', actor, log: '' });
  void build(deployment, repo);
  return deployment;
}

export async function prepareMainRelease(sha: string, actor: string, origin: { automationRunId?: string; automationAttempt?: number } = {}) {
  const user = get('users', actor);
  if (!user || user.disabled || !admin(user)) throw Error('Active administrator required');
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Use an exact commit SHA');
  const repo = all('repos').find((r) => r.self);
  if (!repo) throw Error('Self repository is not registered');
  await git(repo.path, 'merge-base', '--is-ancestor', sha, repo.base);
  if (all('jobs').some((j) => ['running', 'queued'].includes(j.status))) throw Error('Wait for active jobs before preparing a release');
  if (all('releases').some((d) => d.status === 'building')) throw Error('Another update is already building');
  const d = put('releases', { repoId: repo.id, sha, status: 'building', actor, log: '', source: 'managed-main', ...origin });
  audit(actor, 'app.prepare', d.id);
  void build(d, repo);
  return d;
}

async function build(d: Row, repo: Row) {
  const name = `relay-release-${d.id}`;
  let log = '';
  try {
    const path = await locked(repo.id, () => createWorktree(repo, `release-${d.id}`, d.sha, undefined, { detached: true }));
    put('releases', { id: d.id, path });
    await startSandbox(name, path, defaultSandboxImage(), false, { cacheKey: 'self-release', releaseChecks: true });
    const r = await dockerExec(name, 'bun install --frozen-lockfile && bun run build && ORCHESTRA_TEST_CONCURRENCY=2 bun run test', (b) => { log = (log + b.toString()).slice(-100000); put('releases', { id: d.id, log }); }, undefined, 1800);
    if (r.exitCode !== 0) throw Error('Release checks failed. The current version is still running.');
    const health = await dockerExec(name, `RELAY_DATA_DIR=/tmp/orchestra-release-health ORCHESTRA_DATA_DIR=/tmp/orchestra-release-health bun -e 'const {createApp}=await import("./src/server/app.ts");const app=await createApp();await app.listen({host:"127.0.0.1",port:0});const response=await fetch(app.server.address()&&"http://127.0.0.1:"+app.server.address().port+"/api/health");if(!response.ok)throw Error("Release health check failed");await app.close();'`, (b) => { log = (log + b.toString()).slice(-100000); put('releases', { id: d.id, log }); }, undefined, 120);
    if (health.exitCode !== 0) throw Error('Release HTTP health check failed');
    put('releases', { id: d.id, status: 'ready', evidenceSha: d.sha, artifactDigest: await releaseFingerprint(path), health: 'passed', verifiedAt: new Date().toISOString() });
  } catch (e) {
    put('releases', { id: d.id, status: 'failed', error: String(e), log });
  } finally {
    await stopSandbox(name);
  }
}

export async function releaseFingerprint(path: string): Promise<string> {
  return sharedReleaseFingerprint(path, { includePublic: true });
}

export async function resolveReleaseSha(dir: string): Promise<string | undefined> {
  if (existsSync(join(dir, '.git'))) {
    return git(dir, 'rev-parse', 'HEAD');
  }
  const meta = await readReleaseMetadata(dir);
  return meta?.sha;
}

export async function verifyReleaseIdentity(
  dir: string,
  expected: { sha?: string; artifactDigest?: string; source?: string; fingerprintVersion?: number }
): Promise<void> {
  if (existsSync(join(dir, '.git'))) {
    const head = await git(dir, 'rev-parse', 'HEAD');
    if (head !== expected.sha) {
      throw Error('Release source changed since validation; rebuild');
    }
    if (expected.source !== 'github-release' && await git(dir, 'status', '--porcelain', '--untracked-files=no')) {
      throw Error('Release source changed since validation; rebuild');
    }
  } else {
    const meta = await readReleaseMetadata(dir);
    if (!meta || !expected.sha || meta.sha !== expected.sha) {
      throw Error('Release metadata does not match the expected SHA; prepare again');
    }
  }
  if (expected.artifactDigest) {
    const v3 = await sharedReleaseFingerprint(dir, { includePublic: true });
    if (v3 !== expected.artifactDigest) {
      const legacyMatch =
        expected.fingerprintVersion === 2 &&
        (await sharedReleaseFingerprint(dir, { includePublic: false })) === expected.artifactDigest;
      if (!legacyMatch) {
        throw Error('Release artifacts changed since validation; rebuild');
      }
    }
  }
}

async function assertRelease(d: Row) {
  if (d.pruned || !d.path || !existsSync(d.path)) throw Error('Release artifacts were pruned; rebuild this release before activating');
  await verifyReleaseIdentity(d.path, { sha: d.sha, source: d.source });
  if (d.evidenceSha !== d.sha) throw Error('Build evidence does not match the release SHA');
  if (!d.artifactDigest) throw Error('Release artifacts changed since validation; rebuild');
  await verifyReleaseIdentity(d.path, { sha: d.sha, artifactDigest: d.artifactDigest, source: d.source });
}

export async function selfStatus(options: { summary?: boolean; runningSha?: string } = {}) {
  const repo = all('repos').find((r) => r.self);
  const inspect = async (path: string) => {
    try {
      return { path, sha: await git(path, 'rev-parse', 'HEAD'), dirty: await git(path, 'status', '--porcelain') };
    } catch {
      const meta = await readReleaseMetadata(path);
      if (meta?.sha) return { path, sha: meta.sha, version: meta.version, tag: meta.tag };
      return { path, error: 'Unavailable' };
    }
  };
  const runningSha = options.runningSha !== undefined ? options.runningSha : await startupSha;
  const selection = await readSelection(join(dataDir, 'active-release.json'));
  const runningMatchesSelection = Boolean(runningSha && selection?.sha && runningSha === selection.sha);
  if (runningMatchesSelection) {
    if (typeof selection?.deploymentId === 'string' && selection.deploymentId) {
      const selectedRelease = get('releases', selection.deploymentId);
      if (selectedRelease && !selectedRelease.pruned && selectedRelease.status !== 'failed') {
        setActiveRelease(selectedRelease.id);
      }
    } else if (typeof selection?.previousDeploymentId === 'string' && selection.previousDeploymentId) {
      const prevRelease = get('releases', selection.previousDeploymentId);
      if (prevRelease?.status === 'active') {
        put('releases', { id: prevRelease.id, status: 'superseded' });
      }
    }
  }
  const releases = all('releases');
  return {
    repo,
    deployments: options.summary ? releases.map(summarizeRelease) : releases,
    runningSha,
    runningMatchesSelection,
    selection,
    sources: {
      installation: await inspect(process.env.ORCHESTRA_INSTALLATION || resolve('.')),
      mirror: await inspect(join(dataDir, 'self-source')),
      managed: repo ? { path: repo.path, sha: await git(repo.path, 'rev-parse', repo.base), diverged: repo.diverged } : null
    }
  };
}

export function selfReleaseLog(id: string) {
  const d = get('releases', id);
  if (!d) throw Error('Release not found');
  return { id: d.id, log: d.log || '', error: d.error || '' };
}

export async function activateDeployment(id: string, actor: string) {
  const user = get('users', actor);
  if (!user || user.disabled || !admin(user)) throw Error('Active administrator required');
  const d = get('releases', id);
  if (!d || d.status !== 'ready') throw Error('Release is not ready');
  await assertRelease(d);
  if (all('jobs').some((j) => ['running', 'queued'].includes(j.status))) throw Error('Wait for active jobs before switching versions.');
  const selectionPath = join(dataDir, 'active-release.json');
  const saved = await readSelection(selectionPath);
  const hasSavedPath = typeof saved?.path === 'string' && saved.path.length > 0 && existsSync(saved.path);
  const previousPath = hasSavedPath ? saved!.path : resolve('.');
  const previousSha = hasSavedPath
    ? await resolveReleaseSha(previousPath).catch(() => undefined)
    : await resolveReleaseSha(previousPath).catch(() => undefined);
  let previousDigest: string | undefined;
  if (hasSavedPath && saved?.fingerprintVersion === FINGERPRINT_VERSION && saved.path === previousPath && saved.sha === previousSha && typeof saved.artifactDigest === 'string' && saved.artifactDigest) {
    previousDigest = saved.artifactDigest;
  } else if (previousPath === d.path && previousSha === d.sha && d.artifactDigest) {
    previousDigest = d.artifactDigest;
  } else if (previousSha) {
    previousDigest = await releaseFingerprint(previousPath);
  }
  await writeSelection(selectionPath, {
    path: d.path,
    sha: d.sha,
    artifactDigest: d.artifactDigest,
    previous: previousPath,
    previousSha,
    previousDigest,
    deploymentId: id,
    ...(typeof saved?.deploymentId === 'string' && saved.deploymentId && saved.deploymentId !== id ? { previousDeploymentId: saved.deploymentId } : {}),
    fingerprintVersion: FINGERPRINT_VERSION
  });
  setActiveRelease(id);
  audit(actor, 'app.activate', id);
  if (canRestartHost()) {
    setTimeout(() => void command('systemctl', ['--user', 'restart', 'orchestra-workspace.service']).catch((e) => put('releases', { id, error: String(e) })), 1000);
  }
  return { ok: true };
}

export async function rollbackDeployment(actor: string) {
  const user = get('users', actor);
  if (!user || user.disabled || !admin(user)) throw Error('Active administrator required');
  if (all('jobs').some((j) => ['running', 'queued'].includes(j.status))) throw Error('Wait for active jobs before rolling back.');
  const selectionPath = join(dataDir, 'active-release.json');
  const current = await readSelection(selectionPath);
  if (!current || typeof current.previous !== 'string' || !current.previous || !existsSync(current.previous)) {
    throw Error('No previous release is available');
  }
  const sha = await resolveReleaseSha(current.previous).catch(() => undefined);
  if (!sha || !current.previousSha || sha !== current.previousSha || !current.previousDigest) {
    throw Error('Previous release changed or lacks pinned evidence; prepare it again');
  }
  try {
    await verifyReleaseIdentity(current.previous, {
      sha: current.previousSha,
      artifactDigest: current.previousDigest,
      source: 'github-release',
      fingerprintVersion: current.fingerprintVersion
    });
  } catch {
    throw Error('Previous release changed or lacks pinned evidence; prepare it again');
  }
  const nextDigest = await releaseFingerprint(current.previous);
  const prevCurrentDigest = existsSync(current.path) ? await releaseFingerprint(current.path).catch(() => current.artifactDigest) : current.artifactDigest;
  const releases = all('releases');
  const targetRelease =
    (typeof current.previousDeploymentId === 'string' && current.previousDeploymentId
      ? releases.find((r) => r.id === current.previousDeploymentId && !r.pruned && r.status !== 'failed')
      : undefined) ||
    releases.find((r) => !r.pruned && r.status !== 'failed' && r.path === current.previous && r.sha === sha);
  await writeSelection(selectionPath, {
    path: current.previous,
    sha,
    artifactDigest: nextDigest,
    previous: current.path,
    previousSha: current.sha,
    previousDigest: prevCurrentDigest,
    ...(targetRelease
      ? { deploymentId: targetRelease.id }
      : typeof current.previousDeploymentId === 'string' && current.previousDeploymentId
        ? { deploymentId: current.previousDeploymentId }
        : {}),
    ...(typeof current.deploymentId === 'string' && current.deploymentId && current.deploymentId !== targetRelease?.id
      ? { previousDeploymentId: current.deploymentId }
      : {}),
    fingerprintVersion: FINGERPRINT_VERSION
  });
  setActiveRelease(targetRelease?.id);
  audit(actor, 'app.rollback', current.deploymentId || targetRelease?.id || 'previous');
  if (canRestartHost()) {
    setTimeout(() => void command('systemctl', ['--user', 'restart', 'orchestra-workspace.service']).catch(() => {}), 1000);
  }
  return { ok: true };
}

export async function restartApp(
  actor: string,
  deps: { canRestart?: () => boolean; run?: typeof command } = {}
) {
  audit(actor, 'app.restart', 'manual');
  const shouldRestart = deps.canRestart ? deps.canRestart() : canRestartHost();
  const run = deps.run || command;
  if (shouldRestart) {
    setTimeout(() => {
      void run('systemctl', ['--user', 'restart', 'orchestra-workspace.service']).catch(() => {
        if (!deps.run) process.exit(0);
      });
    }, 200);
  }
  return { ok: true, message: 'Restarting Orchestra...' };
}

function spawnLogged(
  exe: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeoutSec: number; onOutput: (chunk: string) => void }
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(exe, args, { cwd: options.cwd, detached: true, env: options.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let expired = false;
    const killGroup = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const timer = setTimeout(() => { expired = true; killGroup(); }, options.timeoutSec * 1000);
    const collect = (buf: Buffer) => {
      const s = buf.toString();
      output = (output + s).slice(-100000);
      options.onOutput(output);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (expired) reject(Error('Docker verification timed out'));
      else resolvePromise({ exitCode: code ?? 1, output });
    });
  });
}

function summarizeTestOutput(output: string): string {
  const lines = output.split('\n');
  const bunLines = lines.filter((l) => /^\s*\d+\s+(pass|fail|skip|todo)\b/i.test(l) || /^Ran\s+\d+\s+tests?\s+across/i.test(l));
  if (bunLines.length) return bunLines.slice(-10).join('\n');
  const tapLines = lines.filter((l) => l.startsWith('# ') && /(tests|suites|pass|fail|cancelled|skipped|duration_ms)/i.test(l));
  if (tapLines.length) return tapLines.slice(-10).join('\n');
  return output.slice(-1500);
}

export async function runDockerVerification(
  actionId: string,
  options: { sha: string; releaseId?: string; changeId?: string; suite: 'docker' | 'all'; testFiles?: string[]; timeout: number }
) {
  const repo = all('repos').find((r) => r.self);
  if (!repo || !repo.path) throw Error('Self repository is not registered');
  if (!/^[0-9a-f]{40}$/.test(options.sha)) throw Error('Use an exact 40-character commit SHA');
  await commitId(repo.path, options.sha);

  let release: Row | undefined;
  if (options.releaseId) {
    release = get('releases', options.releaseId);
    if (!release) throw Error('Release not found');
    if (release.sha !== options.sha) throw Error('Release SHA changed; request verification again');
    if (!['ready', 'active'].includes(release.status)) throw Error('Release must be ready or active before verification');
    await assertRelease(release);
  }

  if (options.changeId) {
    const change = get('changes', options.changeId);
    if (!change || change.repoId !== repo.id) throw Error('Change not found in self repository');
    const expectedSha = change.status === 'merged' ? change.mergedSha : change.sourceSha;
    if (expectedSha !== options.sha) throw Error('Change revision changed; request verification again');
  }

  const tmpRoot = await mkdtemp(join(tmpdir(), 'orchestra-docker-verify-'));
  const tmpData = join(tmpRoot, 'data');
  const tmpHome = join(tmpRoot, 'home');
  await mkdir(tmpData, { recursive: true, mode: 0o700 });
  await mkdir(tmpHome, { recursive: true, mode: 0o700 });

  let workDir = release?.path || '';
  let ephemeral = false;
  let combinedLog = '';

  const start = Date.now();
  try {
    if (!workDir || !existsSync(workDir) || !existsSync(join(workDir, 'node_modules'))) {
      workDir = join(tmpRoot, 'work');
      ephemeral = true;
      await git(repo.path, 'worktree', 'add', '--detach', workDir, options.sha);
      if (!existsSync(join(workDir, 'node_modules'))) {
        if (existsSync(join(workDir, 'bun.lock')) || existsSync(join(workDir, 'bun.lockb'))) {
          const cacheDir = join(dataDir, 'bun-cache', 'self-release');
          await mkdir(cacheDir, { recursive: true, mode: 0o700 });
          const bunEnv = {
            ...process.env,
            HOME: tmpHome,
            TMPDIR: tmpRoot,
            BUN_INSTALL_CACHE_DIR: cacheDir
          };
          const install = await spawnLogged(process.execPath, ['install', '--frozen-lockfile'], {
            cwd: workDir,
            env: bunEnv,
            timeoutSec: Math.min(options.timeout, 300),
            onOutput: (out) => { put('adminActions', { id: actionId, log: String(redact(out)) }); }
          });
          combinedLog = String(redact(install.output.slice(-100000)));
          put('adminActions', { id: actionId, log: combinedLog });
          if (install.exitCode !== 0) throw Error(`bun install exited ${install.exitCode}`);
        } else if (existsSync(join(workDir, 'package-lock.json'))) {
          const cacheDir = join(dataDir, 'npm-cache', 'self-release');
          await mkdir(cacheDir, { recursive: true, mode: 0o700 });
          const npmEnv = {
            ...process.env,
            HOME: tmpHome,
            TMPDIR: tmpRoot,
            npm_config_cache: cacheDir,
            npm_config_prefer_offline: 'true',
            npm_config_fund: 'false',
            npm_config_update_notifier: 'false'
          };
          const install = await spawnLogged('npm', ['ci'], {
            cwd: workDir,
            env: npmEnv,
            timeoutSec: Math.min(options.timeout, 300),
            onOutput: (out) => { put('adminActions', { id: actionId, log: String(redact(out)) }); }
          });
          combinedLog = String(redact(install.output.slice(-100000)));
          put('adminActions', { id: actionId, log: combinedLog });
          if (install.exitCode !== 0) throw Error(`npm ci exited ${install.exitCode}`);
        }
      }
    }

    let files: string[];
    if (options.testFiles?.length) {
      files = options.testFiles;
      for (const f of files) {
        if (!existsSync(join(workDir, f))) throw Error(`Test file not found: ${f}`);
      }
    } else {
      const testsDir = join(workDir, 'tests');
      if (!existsSync(testsDir)) throw Error('No tests directory found');
      const allTests = (await readdir(testsDir)).filter((f) => f.endsWith('.test.ts')).sort().map((f) => `tests/${f}`);
      if (options.suite === 'all') {
        files = allTests;
      } else {
        const dockerFiles: string[] = [];
        for (const f of allTests) {
          const body = await readFile(join(workDir, f), 'utf8');
          if (body.includes('ORCHESTRA_DOCKER_TEST') || body.includes('RELAY_DOCKER_TEST')) dockerFiles.push(f);
        }
        if (!dockerFiles.length) throw Error('No Docker-gated test files found');
        files = dockerFiles;
      }
    }

    const testEnv: Record<string, string | undefined> = {
      ...process.env,
      NODE_ENV: 'test',
      RELAY_DATA_DIR: tmpData,
      ORCHESTRA_DATA_DIR: tmpData,
      ORCHESTRA_DOCKER_TEST: '1',
      RELAY_DOCKER_TEST: '1',
      HOME: tmpHome,
      TMPDIR: tmpRoot
    };
    delete testEnv.NODE_TEST_CONTEXT;
    delete testEnv.NODE_TEST_ENTRYPOINT;

    const concurrency = options.suite === 'docker' ? 1 : 2;
    const exe = process.execPath;
    const args = ['test', ...(concurrency > 1 ? [`--parallel=${concurrency}`] : ['--isolate']), `--timeout=${Math.max(60000, options.timeout * 1000)}`, ...files];

    const basePrefix = combinedLog ? `${combinedLog}\n` : '';
    const result = await spawnLogged(exe, args, {
      cwd: workDir,
      env: testEnv,
      timeoutSec: options.timeout,
      onOutput: (out) => {
        const merged = String(redact((basePrefix + out).slice(-100000)));
        put('adminActions', { id: actionId, log: merged });
      }
    });
    combinedLog = String(redact((basePrefix + result.output).slice(-100000)));
    put('adminActions', { id: actionId, log: combinedLog });

    if (release) {
      const postDigest = await releaseFingerprint(release.path);
      if (postDigest !== release.artifactDigest) throw Error('Release artifacts changed during verification');
    }

    if (result.exitCode !== 0) {
      throw Error(`Docker test verification exited ${result.exitCode}. Inspect action ${actionId} for full log.`);
    }

    return {
      ok: true,
      sha: options.sha,
      ...(options.releaseId ? { releaseId: options.releaseId } : {}),
      ...(options.changeId ? { changeId: options.changeId } : {}),
      suite: options.suite,
      testFiles: files,
      durationMs: Date.now() - start,
      summary: summarizeTestOutput(result.output)
    };
  } finally {
    if (ephemeral && workDir) {
      await git(repo.path, 'worktree', 'remove', '--force', workDir).catch(() => {});
      await git(repo.path, 'worktree', 'prune').catch(() => {});
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

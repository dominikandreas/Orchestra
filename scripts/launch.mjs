import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { isSupportedBunVersion, MIN_BUN_VERSION } from './check-bun.mjs';

for (const [name, value] of Object.entries(process.env)) {
  if (name.startsWith('ORCHESTRA_') && value !== undefined) {
    process.env['RELAY_' + name.slice(10)] = value;
  }
}

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const data = process.env.RELAY_DATA_DIR || join(root, '.data');
const selection = join(data, 'active-release.json');

let selected = root;
let saved;
if (existsSync(selection)) {
  try {
    const parsed = JSON.parse(readFileSync(selection, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.path === 'string' && parsed.path && existsSync(parsed.path)) {
      saved = parsed;
      selected = parsed.path;
    }
  } catch {
    saved = undefined;
  }
}

function writeSelection(payload) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const tmp = `${selection}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, selection);
}

const usesBun = (dir) => existsSync(join(dir, 'bun.lock'));

function releaseFingerprint(dir) {
  const hash = createHash('sha256');
  const walk = (relative) => {
    const full = join(dir, relative);
    const stat = lstatSync(full);
    hash.update(relative + '\0');
    if (stat.isSymbolicLink()) {
      hash.update('link:' + readlinkSync(full));
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) {
        walk(join(relative, name));
      }
    } else {
      hash.update(readFileSync(full));
    }
  };
  const lockfiles = usesBun(dir)
    ? ['bun.lock']
    : ['package-lock.json', join('node_modules', '.package-lock.json')];
  for (const name of ['src', 'scripts', 'dist', 'package.json', ...lockfiles]) {
    if (existsSync(join(dir, name))) walk(name);
  }
  return hash.digest('hex');
}

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX'].includes(k)));

function previousVerified() {
  try {
    if (typeof saved?.previous !== 'string' || !saved.previous || !existsSync(saved.previous)) return false;
    if (!saved.previousSha || !saved.previousDigest) return false;
    if (execFileSync('git', ['-C', saved.previous, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: gitEnv }).trim() !== saved.previousSha) {
      return false;
    }
    return releaseFingerprint(saved.previous) === saved.previousDigest;
  } catch {
    return false;
  }
}

function start(path) {
  const bun = usesBun(path);
  const runtime = bun === Boolean(process.versions.bun) ? process.execPath : bun ? 'bun' : 'node';
  const args = bun ? ['src/server/index.ts'] : ['--import', 'tsx', 'src/server/index.ts'];
  if (bun) {
    try {
      const version = process.versions.bun || execFileSync(runtime, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
      if (!isSupportedBunVersion(version)) throw new Error(`found Bun ${version}`);
    } catch (error) {
      console.error(`Orchestra requires Bun >= ${MIN_BUN_VERSION} for ${path}: ${error.message}`);
      // Share the startup failure path so a verified Node release can still recover.
      return null;
    }
  }
  const child = spawn(runtime, args, {
    cwd: path,
    stdio: 'inherit',
    env: { ...process.env, ORCHESTRA_DATA_DIR: data, RELAY_DATA_DIR: data, ORCHESTRA_INSTALLATION: root }
  });
  child.on('error', (error) => console.error(`Could not start Orchestra with ${runtime}: ${error.message}`));
  return child;
}

let child = start(selected);
let stopping = false;
const shutdown = (signal) => {
  stopping = true;
  child?.kill(signal);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const launched = Date.now();
const exitStatus = (code, signal) => (stopping ? (code ?? 0) : (code ?? (signal ? 1 : 0)));

function onStartupExit(code, signal) {
  const crashed = !stopping && (code !== 0 || signal !== null);
  if (crashed && saved?.previous && Date.now() - launched < 30000 && previousVerified()) {
    console.error('Release failed to start; restoring previous version.');
    writeSelection({
      path: saved.previous,
      sha: saved.previousSha,
      artifactDigest: saved.previousDigest,
      previous: selected,
      previousSha: saved.sha,
      previousDigest: saved.artifactDigest,
      ...(typeof saved.previousDeploymentId === 'string' && saved.previousDeploymentId ? { deploymentId: saved.previousDeploymentId } : {}),
      ...(typeof saved.deploymentId === 'string' && saved.deploymentId ? { previousDeploymentId: saved.deploymentId } : {}),
      fingerprintVersion: 2
    });
    child = start(saved.previous);
    if (child) child.once('close', (c, s) => process.exit(exitStatus(c, s)));
    else process.exit(1);
  } else {
    process.exit(exitStatus(code, signal));
  }
}
if (child) child.once('close', onStartupExit);
else onStartupExit(1, null);

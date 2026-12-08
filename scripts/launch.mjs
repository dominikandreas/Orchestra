import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync, renameSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';

const _bunVer = String(process.versions?.bun || "").match(/^(\d+)\.(\d+)\.(\d+)/);
if (!_bunVer || Number(_bunVer[1]) < 1 || (Number(_bunVer[1]) === 1 && (Number(_bunVer[2]) < 4 || (Number(_bunVer[2]) === 4 && Number(_bunVer[3]) < 5)))) {
  console.error(`Orchestra requires Bun >= 1.4.5 (found ${process.versions?.bun ? "Bun " + process.versions.bun : process.execPath}).`);
  process.exit(1);
}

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
  for (const name of ['src', 'scripts', 'dist', 'package.json', 'bun.lock']) {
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

const start = (path) =>
  spawn(process.execPath, ['src/server/index.ts'], {
    cwd: path,
    stdio: 'inherit',
    env: { ...process.env, ORCHESTRA_DATA_DIR: data, RELAY_DATA_DIR: data, ORCHESTRA_INSTALLATION: root }
  });

let child = start(selected);
let stopping = false;
const shutdown = (signal) => {
  stopping = true;
  child.kill(signal);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const launched = Date.now();
const exitStatus = (code, signal) => (stopping ? (code ?? 0) : (code ?? (signal ? 1 : 0)));

child.on('exit', (code, signal) => {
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
    child.on('exit', (c, s) => process.exit(exitStatus(c, s)));
  } else {
    process.exit(exitStatus(code, signal));
  }
});

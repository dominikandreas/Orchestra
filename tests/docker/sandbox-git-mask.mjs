#!/usr/bin/env node
// Real-Docker verification of the sandbox .git mask (startSandbox in src/server/docker.ts).
//
// Run as:  npm run test:docker
//
// Not part of `npm test` (the default glob is tests/*.test.ts). Exits 0 with a
// SKIP message when docker or the sandbox image is unavailable. The image is
// ORCHESTRA_SANDBOX_IMAGE (alias RELAY_SANDBOX_IMAGE), default node:24-bookworm.
// The TypeScript server code is loaded by re-executing this file with
// `node --import tsx`.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const IMAGE = process.env.ORCHESTRA_SANDBOX_IMAGE || process.env.RELAY_SANDBOX_IMAGE || 'node:24-bookworm';
const SECRET = 'SECRETTOKEN-7f3a9c';

function dockerOut(args, timeout = 120000) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout });
}

// ---- parent (plain node): preflight, then re-exec with tsx -----------------
if (process.env.ORCHESTRA_MASK_CHILD !== '1') {
  const info = dockerOut(['info', '--format', '{{.ServerVersion}}'], 15000);
  if (info.error || info.status !== 0) {
    console.log(`SKIP: docker is missing or unreachable (${(info.error && info.error.message) || info.stderr.trim()})`);
    process.exit(0);
  }
  const img = dockerOut(['image', 'inspect', IMAGE], 15000);
  if (img.status !== 0) {
    console.log(`SKIP: sandbox image ${IMAGE} is not available locally (docker build -t ${IMAGE} docker/sandbox, or set ORCHESTRA_SANDBOX_IMAGE)`);
    process.exit(0);
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'orchestra-mask-data-'));
  let child;
  try {
    child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: { ...process.env, ORCHESTRA_MASK_CHILD: '1', NODE_ENV: 'test', ORCHESTRA_DATA_DIR: dataDir, RELAY_DATA_DIR: dataDir }
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
  process.exit(child?.status ?? 1);
}

// ---- child (tsx): the actual checks ----------------------------------------
const { startSandbox, stopSandbox } = await import('../../src/server/docker.ts');

const work = mkdtempSync(join(tmpdir(), 'orchestra-mask-'));
const prefix = `orchestra-mask-test-${process.pid}`;
const started = new Set();
let failures = 0;
let checks = 0;

function check(cond, message) {
  checks++;
  if (!cond) { failures++; console.error(`  FAIL: ${message}`); }
}
function log(msg) { console.log(msg); }

async function cleanup() {
  for (const name of started) dockerOut(['rm', '-f', name], 30000);
  rmSync(work, { recursive: true, force: true });
}
process.on('SIGINT', () => { void cleanup().then(() => process.exit(130)); });

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'
};
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
  if (r.status !== 0) throw Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// Content hash of a path (types, names, bytes, symlink targets), without following symlinks.
function snapshot(p) {
  const h = createHash('sha256');
  const walk = (f) => {
    const st = lstatSync(f, { throwIfNoEntry: false });
    if (!st) { h.update(`missing:${f}\n`); return; }
    if (st.isSymbolicLink()) h.update(`link:${f}:${readlinkSync(f)}\n`);
    else if (st.isDirectory()) {
      h.update(`dir:${f}\n`);
      for (const e of readdirSync(f).sort()) walk(join(f, e));
    } else h.update(`file:${f}:${readFileSync(f).toString('hex')}\n`);
  };
  walk(p);
  return h.digest('hex');
}

function makeSource(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'file.txt'), 'hello\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

function plantSecrets(gitDir) {
  writeFileSync(join(gitDir, 'config'), `[remote "origin"]\n\turl = https://user:${SECRET}@example.com/r.git\n`, { flag: 'a' });
  writeFileSync(join(gitDir, 'legacy-credentials'), SECRET);
}

let counter = 0;
function nextName() { const n = `${prefix}-${counter++}`; started.add(n); return n; }

function sh(name, script) {
  return spawnSync('docker', ['exec', name, 'sh', '-c', script], { encoding: 'utf8', timeout: 60000 });
}

function assertMasked(name, { readOnly, label }) {
  const q = (s, desc) => { const r = sh(name, s); check(r.status === 0, `${label}: ${desc} (exit ${r.status}: ${r.stdout}${r.stderr})`); return r; };
  q('test ! -L /workspace/.git', '.git is not a symlink');
  q('if [ -d /workspace/.git ]; then [ -z "$(ls -A /workspace/.git)" ]; else [ ! -s /workspace/.git ]; fi', '.git is empty');
  q('! cat /workspace/.git/config 2>/dev/null | grep -q .', '.git/config unreadable/empty');
  q(`! grep -rIs '${SECRET}' /workspace/.git 2>/dev/null | grep -q .`, 'no credentials under .git');
  q(`! grep -rIs --exclude-dir=.git '${SECRET}' /workspace 2>/dev/null | grep -q .`, 'no credentials anywhere in workspace');
  q('test ! -e /orchestra-git || ! cat /orchestra-git/config 2>/dev/null | grep -q .', '/orchestra-git/config absent or empty');
  q('test ! -e /orchestra-git', '/orchestra-git not mounted');
  q(`! env | grep -q '${SECRET}'`, 'no credentials in environment');
  const gitRev = sh(name, 'cd /workspace && git rev-parse HEAD');
  check(gitRev.status !== 0, `${label}: git rev-parse must fail inside the sandbox`);
  q('! (: > /workspace/.git/probe) 2>/dev/null', 'cannot create files under .git');
  q('! rm -rf /workspace/.git 2>/dev/null; test -e /workspace/.git', '.git cannot be removed');
  q('! mv /workspace/.git /workspace/.git-moved 2>/dev/null; test -e /workspace/.git', '.git cannot be renamed away');
  q('awk \'$5=="/workspace/.git" && $6 ~ /(^|,)ro(,|$)/ {f=1} END{exit !f}\' /proc/self/mountinfo || { while read -r _ _ _ _ mp opts _; do [ "$mp" = /workspace/.git ] && case ",$opts," in *,ro,*) exit 0;; esac; done < /proc/self/mountinfo; exit 1; }', '.git is a read-only mount point');
  const write = sh(name, 'echo ok > /workspace/probe.txt && cat /workspace/probe.txt');
  if (readOnly) check(write.status !== 0, `${label}: read-only workspace must reject writes`);
  else check(write.status === 0 && write.stdout.trim() === 'ok', `${label}: writes under /workspace must work (${write.stderr})`);
  const inspect = dockerOut(['inspect', name]);
  check(!inspect.stdout.includes(SECRET), `${label}: docker inspect must not expose credentials`);
}

async function scenario(label, path, { readOnly = false, protectedPaths = [], expectReject = false } = {}) {
  log(`- ${label}${readOnly ? ' (read-only)' : ''}`);
  const before = protectedPaths.map(snapshot);
  const name = nextName();
  let err;
  try { await startSandbox(name, path, IMAGE, readOnly); } catch (e) { err = e; }
  if (expectReject) {
    check(Boolean(err), `${label}: startSandbox must fail closed`);
    check(dockerOut(['inspect', name]).status !== 0, `${label}: no container may exist after rejection`);
  } else {
    check(!err, `${label}: startSandbox failed: ${err && err.message}`);
    if (!err) assertMasked(name, { readOnly, label });
  }
  await stopSandbox(name);
  protectedPaths.forEach((p, i) => check(snapshot(p) === before[i], `${label}: host entry ${p} must be unmodified`));
}

try {
  log(`Sandbox .git mask checks, image ${IMAGE}`);

  // 1. Non-linked repo: .git is a real directory with credentials.
  const plain = makeSource('plain');
  plantSecrets(join(plain, '.git'));
  await scenario('non-linked .git directory', plain, { protectedPaths: [join(plain, '.git')] });
  await scenario('non-linked .git directory', plain, { readOnly: true, protectedPaths: [join(plain, '.git')] });

  // 2. Linked worktree of a bare repo kept at an /orchestra-git-style location.
  const bareSrc = makeSource('bare-src');
  const bare = join(work, 'orchestra-git', 'repos', 'abc');
  mkdirSync(dirname(bare), { recursive: true });
  git(work, 'clone', '-q', '--bare', bareSrc, bare);
  plantSecrets(bare);
  const wt = join(work, 'linked-wt');
  git(bare, 'worktree', 'add', '-q', '-b', 'wt', wt, 'main');
  check(readFileSync(join(wt, '.git'), 'utf8').startsWith('gitdir: '), 'fixture: linked worktree has a .git file');
  writeFileSync(join(bare, 'worktrees', 'linked-wt', 'config.worktree'), SECRET);
  await scenario('linked worktree (.git file)', wt, { protectedPaths: [join(wt, '.git'), bare] });
  await scenario('linked worktree (.git file)', wt, { readOnly: true, protectedPaths: [join(wt, '.git'), bare] });

  // 3. Symlinked .git: cannot be masked safely, must fail closed and stay untouched.
  const linked = join(work, 'symlinked');
  mkdirSync(linked);
  symlinkSync(join(plain, '.git'), join(linked, '.git'));
  await scenario('symlinked .git', linked, { protectedPaths: [join(linked, '.git'), join(plain, '.git')], expectReject: true });

  // 4. No .git at all: /workspace/.git inside the container is masked, and on the host
  // startSandboxLocked creates no git metadata (runc may create at most an empty .git mountpoint dir on a writable bind mount).
  const bareDir = join(work, 'no-git');
  mkdirSync(bareDir);
  writeFileSync(join(bareDir, 'a.txt'), 'x');
  await scenario('no .git', bareDir, { protectedPaths: [join(bareDir, 'a.txt')] });
  const bareGit = lstatSync(join(bareDir, '.git'), { throwIfNoEntry: false });
  check(
    bareGit === undefined || (!bareGit.isSymbolicLink() && bareGit.isDirectory() && readdirSync(join(bareDir, '.git')).length === 0),
    'no .git: host .git is absent or at most an empty mountpoint directory'
  );

  // 5. Adversarial: swap .git between the host-side check and `docker run`.
  log('- racing replacement of .git (dir <-> symlink <-> file <-> absent)');
  const raceRepo = makeSource('race');
  plantSecrets(join(raceRepo, '.git'));
  const hold = join(work, 'race-hold');
  mkdirSync(hold);
  const stopFile = join(work, 'race-stop');
  const racerCode = `
    const fs = require('fs');
    const [repo, hold, stopFile] = process.argv.slice(1);
    const g = repo + '/.git', real = hold + '/real';
    const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.random() * 4);
    const restore = () => {
      try { const st = fs.lstatSync(g); if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(g); else if (st.isDirectory() && fs.existsSync(real)) fs.rmdirSync(g); } catch {}
      try { if (fs.existsSync(real) && !fs.existsSync(g)) fs.renameSync(real, g); } catch {}
    };
    while (!fs.existsSync(stopFile)) {
      try { fs.renameSync(g, real); } catch {}
      nap();
      try { fs.symlinkSync(real, g); } catch {}
      nap();
      try { fs.unlinkSync(g); } catch {}
      try { fs.writeFileSync(g, 'gitdir: /nonexistent\\n'); } catch {}
      nap();
      restore();
      nap();
    }
    restore();
  `;
  const originalGit = snapshot(join(raceRepo, '.git'));
  const racer = spawn(process.execPath, ['-e', racerCode, raceRepo, hold, stopFile], { stdio: 'inherit' });
  const racerDone = new Promise((resolve) => racer.on('exit', resolve));
  let rejected = 0; let ok = 0; const reasons = new Map();
  for (let i = 0; i < 25; i++) {
    const name = nextName();
    let err;
    try { await startSandbox(name, raceRepo, IMAGE, i % 2 === 0); } catch (e) { err = e; }
    if (err) {
      rejected++;
      const why = String(err.message).split('\n')[0].slice(0, 110);
      reasons.set(why, (reasons.get(why) || 0) + 1);
      check(dockerOut(['inspect', '--format', '{{.State.Running}}', name]).stdout.trim() !== 'true', `race #${i}: a rejected start must not leave a running container`);
    } else {
      ok++;
      // A successful start means the in-container verification passed; re-check independently.
      const r = sh(name, `test ! -L /workspace/.git && (if [ -d /workspace/.git ]; then [ -z "$(ls -A /workspace/.git)" ]; else [ ! -s /workspace/.git ]; fi) && ! grep -rIs '${SECRET}' /workspace/.git | grep -q .`);
      check(r.status === 0, `race #${i}: started sandbox exposes .git content (${r.stdout}${r.stderr})`);
    }
    await stopSandbox(name);
  }
  writeFileSync(stopFile, '1');
  await racerDone;
  log(`  race outcome: ${ok} started+verified, ${rejected} rejected (fail closed)`);
  for (const [why, n] of reasons) log(`    ${n}x ${why}`);
  check(snapshot(join(raceRepo, '.git')) === originalGit, 'race: host .git content must be unmodified after the race');

  // 6. Concurrent starts on one worktree are serialized and all end up masked.
  log('- concurrent starts on one worktree');
  const names = [nextName(), nextName(), nextName()];
  const results = await Promise.allSettled(names.map((n) => startSandbox(n, plain, IMAGE, true)));
  results.forEach((r, i) => check(r.status === 'fulfilled', `concurrent #${i}: ${r.reason && r.reason.message}`));
  names.forEach((n, i) => { if (results[i].status === 'fulfilled') assertMasked(n, { readOnly: true, label: `concurrent #${i}` }); });
  for (const n of names) await stopSandbox(n);
} finally {
  await cleanup();
}

if (failures) {
  console.error(`\nFAILED: ${failures} of ${checks} checks`);
  process.exit(1);
}
console.log(`\nOK: ${checks} checks passed`);

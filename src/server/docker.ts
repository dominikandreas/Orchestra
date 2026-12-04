import { join } from 'node:path';
import { chmodSync, chownSync, lchownSync, mkdirSync, readdirSync, realpathSync, statSync, lstatSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dataDir } from './store.js';
import { command } from './git.js';

export type SandboxOptions = {
 cacheKey?: string;
};

export function sanitizeCacheKey(raw?: string): string {
 const clean = (raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
 return clean || 'default';
}

function sandboxUserIds() {
 return {
  uid: process.getuid?.() || 1000,
  gid: process.getgid?.() || 1000
 };
}

function chownRecursive(targetPath: string, uid: number, gid: number) {
 chownSync(targetPath, uid, gid);
 for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
  const full = join(targetPath, entry.name);
  if (entry.isSymbolicLink()) lchownSync(full, uid, gid);
  else if (entry.isDirectory()) chownRecursive(full, uid, gid);
  else chownSync(full, uid, gid);
 }
}

const KILL_EXEC_SCRIPT = [
 'for p in /proc/[0-9]*; do',
 ' pid=${p#/proc/};',
 ' [ "$pid" = "$$" ] || [ "$pid" = "1" ] && continue;',
 ' while IFS= read -r -d "" kv || [ -n "$kv" ]; do',
 '  if [ "$kv" = "ORCHESTRA_EXEC_ID=$1" ]; then',
 '   kill -KILL "$pid" 2>/dev/null || true;',
 '   break;',
 '  fi;',
 ' done < "$p/environ" 2>/dev/null || true;',
 'done'
].join(' ');

export async function dockerExec(name: string, cmd: string, onData: (b: Buffer) => void, signal?: AbortSignal, timeout = 120) {
 if (signal?.aborted) return { exitCode: 137 };
 const execId = randomUUID();
 return new Promise<{ exitCode: number }>((resolve, reject) => {
  const p = spawn('docker', ['exec', '--env', `ORCHESTRA_EXEC_ID=${execId}`, name, 'bash', '-lc', cmd], {
   stdio: ['ignore', 'pipe', 'pipe']
  });
  let stopped = false;
  let settled = false;
  let cleanupPromise: Promise<unknown> | undefined;

  const stop = () => {
   if (stopped || settled) return;
   stopped = true;
   clearTimeout(timer);
   signal?.removeEventListener('abort', stop);
   try { p.kill('SIGKILL'); } catch {}
   // Kill only processes belonging to this exec invocation; never kill the sandbox container itself.
   cleanupPromise = command('docker', ['exec', name, 'bash', '-c', KILL_EXEC_SCRIPT, '_', execId], undefined, 5000).catch(() => {});
  };

  const timer = setTimeout(stop, Math.max(0, Math.min(timeout, 1800)) * 1000);
  signal?.addEventListener('abort', stop, { once: true });
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  p.on('error', (e) => {
   clearTimeout(timer);
   signal?.removeEventListener('abort', stop);
   if (settled) return;
   settled = true;
   reject(e);
  });
  p.on('close', (c) => {
   clearTimeout(timer);
   signal?.removeEventListener('abort', stop);
   if (settled) return;
   settled = true;
   void (cleanupPromise ?? Promise.resolve()).then(() => resolve({ exitCode: stopped ? 137 : c ?? 1 }));
  });
 });
}

// ---- startSandbox serialization -------------------------------------------
// In-process async mutex keyed by canonical worktree path and container name.
// Keys are acquired in sorted order so overlapping key sets cannot deadlock.
// (Separate worker processes are not covered by this mutex; the post-start
// verification below is what makes a cross-process race fail closed.)
const lockTails = new Map<string, Promise<void>>();

export async function withSandboxLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
 const releases: Array<() => void> = [];
 try {
  for (const key of [...new Set(keys)].sort()) {
   const prev = lockTails.get(key) ?? Promise.resolve();
   let release!: () => void;
   const gate = new Promise<void>((resolve) => { release = resolve; });
   const tail = prev.then(() => gate);
   lockTails.set(key, tail);
   releases.push(() => {
    release();
    if (lockTails.get(key) === tail) lockTails.delete(key);
   });
   await prev;
  }
  return await fn();
 } finally {
  for (const release of releases.reverse()) release();
 }
}

// Host-side proof that the Git mask is really in place, checked immediately after
// `docker run` returns and before any command runs inside the container. No command
// is executed inside the container itself, preserving the no-exec invariant for
// onboarding/isolated jobs. Inspects the container's actual mount table (not the
// arguments we passed) so a mount substitution between check and setup fails closed.
function verifyGitMaskMounts(mountsJson: string, workspace: string): void {
 let mounts: any[];
 try {
  mounts = JSON.parse(mountsJson);
  if (!Array.isArray(mounts)) throw Error('not an array');
 } catch {
  throw Error('Sandbox Git mask verification failed: unreadable container mounts');
 }
 const gitPath = join(workspace, '.git');
 const gitMask = mounts.find((m) => m?.Destination === '/workspace/.git');
 const readOnly = gitMask?.RW === false || String(gitMask?.Mode || '').split(',').includes('ro');
 const masked = !!gitMask && readOnly && (
  gitMask.Type === 'tmpfs' || (gitMask.Type === 'bind' && gitMask.Source === '/dev/null')
 );
 if (!masked) throw Error('Sandbox Git mask verification failed: /workspace/.git is not a read-only mask');
 for (const m of mounts) {
  if (m?.Type === 'bind' && typeof m?.Source === 'string' &&
      (m.Source === gitPath || m.Source.startsWith(gitPath + '/'))) {
   throw Error('Sandbox Git mask verification failed: host .git is bind-mounted');
  }
  if (typeof m?.Destination === 'string' &&
      (m.Destination === '/orchestra-git' || m.Destination.startsWith('/orchestra-git/'))) {
   throw Error('Sandbox Git mask verification failed: /orchestra-git is mounted');
  }
 }
}

export async function startSandbox(name: string, path: string, image: string, readOnly = false, options: SandboxOptions = {}) {
 if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/.test(image)) throw Error('Invalid container image');
 if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw Error('Invalid container name');
 const workspace = realpathSync(path);
 assertMountSafe(workspace);
 return withSandboxLocks([`path:${workspace}`, `name:${name}`], () => startSandboxLocked(name, workspace, image, readOnly, options));
}

function assertMountSafe(p: string) {
 // --mount takes a comma-separated key=value list: a comma/newline would inject mount options.
 if (/[,\n\r\0]/.test(p)) throw Error('Unsupported characters in sandbox path');
}

async function startSandboxLocked(name: string, workspace: string, image: string, readOnly: boolean, options: SandboxOptions) {
 // Never mount host Git metadata: config masks do not hide worktree configs,
 // hooks, alternate object stores, or arbitrary credential-bearing files.
 // Until a safe scoped Git view exists, Git is unavailable inside sandboxes.
 //
 // /workspace/.git is ALWAYS covered by an empty read-only mount whose type
 // matches the host entry (docker cannot bind a dir over a file or vice versa):
 //   directory or missing -> read-only tmpfs (docker creates the mountpoint
 //     inside the container; nothing is created on the host);
 //   file -> read-only bind of /dev/null;
 //   symlink / other -> rejected (a mount through a symlink cannot be guaranteed).
 // The existing host worktree is never modified: no .git entry is created,
 // replaced, or removed here.
 if (realpathSync(workspace) !== workspace) throw Error('Sandbox path changed while starting');
 const gitPath = join(workspace, '.git');
 const metadata = lstatOrNull(gitPath);
 if (metadata && (metadata.isSymbolicLink() || (!metadata.isFile() && !metadata.isDirectory()))) throw Error('Unsupported sandbox Git metadata');
 const { uid, gid } = sandboxUserIds();
 const args = [
  'run', '-d', '--name', name, '--label', 'relay.managed=true',
  '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--pids-limit=256', '--memory=2g', '--cpus=2',
  '--user', `${uid}:${gid}`,
  '--mount', `type=bind,source=${workspace},target=/workspace${readOnly ? ',readonly' : ''}`,
  ...(!metadata || metadata.isDirectory()
   ? ['--tmpfs', '/workspace/.git:ro,noexec,nosuid,nodev']
   : ['--mount', 'type=bind,source=/dev/null,target=/workspace/.git,readonly']),
  '--workdir', '/workspace',
  '--env', 'HOME=/tmp'
 ];
 if (!readOnly) {
  const cacheRoot = join(dataDir, 'npm-cache');
  const cacheDir = join(cacheRoot, sanitizeCacheKey(options.cacheKey));
  assertMountSafe(cacheDir);
  mkdirSync(cacheRoot, { recursive: true, mode: 0o755 });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheRoot, 0o755);
  chmodSync(cacheDir, 0o700);
  if (process.getuid?.() === 0 || statSync(cacheDir).uid !== uid) {
   if (statSync(cacheRoot).uid === 0) chownSync(cacheRoot, uid, gid);
   chownRecursive(cacheDir, uid, gid);
  }
  args.push(
   '--mount', `type=bind,source=${cacheDir},target=/npm-cache`,
   '--env', 'npm_config_cache=/npm-cache',
   '--env', 'npm_config_prefer_offline=true',
   '--env', 'npm_config_fund=false',
   '--env', 'npm_config_update_notifier=false'
  );
 }
 args.push(image, 'sleep', 'infinity');
 // Last host-side re-check immediately before docker resolves the mount point.
 // A missing entry must still be missing; a present entry must be the same
 // file/directory (same ino/dev/kind). Anything else fails closed.
 const recheck = lstatOrNull(gitPath);
 if (!metadata) {
  if (recheck) throw Error('Sandbox Git metadata changed while starting');
 } else if (!recheck || recheck.ino !== metadata.ino || recheck.dev !== metadata.dev || recheck.isFile() !== metadata.isFile() || recheck.isDirectory() !== metadata.isDirectory()) {
  throw Error('Sandbox Git metadata changed while starting');
 }
 await command('docker', args, undefined, 180000);
 // Fail closed: prove the mask is really in place before anything runs.
 try {
  const mountsJson = await command('docker', ['inspect', '--format', '{{json .Mounts}}', name], undefined, 20000);
  verifyGitMaskMounts(mountsJson, workspace);
 } catch (e) {
  await stopSandbox(name);
  throw e instanceof Error && e.message.startsWith('Sandbox Git mask verification failed')
   ? e : Error(`Sandbox Git mask verification failed: ${String(e)}`);
 }
}

function lstatOrNull(p: string) {
 try { return lstatSync(p); } catch (e: any) { if (e?.code === 'ENOENT') return null; throw e; }
}

export const stopSandbox = (name: string) => command('docker', ['rm', '-f', name]).catch(() => {});

import { relative, join } from 'node:path';
import { chmodSync, chownSync, lchownSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dataDir } from './store.js';
import { command, git } from './git.js';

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

export async function startSandbox(name: string, path: string, image: string, readOnly = false, options: SandboxOptions = {}) {
 if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/.test(image)) throw Error('Invalid container image');
 const gitDir = await git(path, 'rev-parse', '--absolute-git-dir');
 const commonDir = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
 const { uid, gid } = sandboxUserIds();
 const args = [
  'run', '-d', '--name', name, '--label', 'relay.managed=true',
  '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--pids-limit=256', '--memory=2g', '--cpus=2',
  '--user', `${uid}:${gid}`,
  '--mount', `type=bind,source=${path},target=/workspace${readOnly ? ',readonly' : ''}`,
  '--mount', `type=bind,source=${path}/.git,target=/workspace/.git,readonly`,
  '--mount', `type=bind,source=${commonDir},target=/orchestra-git,readonly`,
  '--mount', 'type=bind,source=/dev/null,target=/orchestra-git/config,readonly',
  '--env', `GIT_DIR=/orchestra-git/${relative(commonDir, gitDir)}`,
  '--env', 'GIT_COMMON_DIR=/orchestra-git',
  '--env', 'GIT_WORK_TREE=/workspace',
  '--env', 'GIT_OPTIONAL_LOCKS=0',
  '--workdir', '/workspace',
  '--env', 'HOME=/tmp'
 ];
 if (!readOnly) {
  const cacheRoot = join(dataDir, 'npm-cache');
  const cacheDir = join(cacheRoot, sanitizeCacheKey(options.cacheKey));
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
 await command('docker', args, undefined, 180000);
}

export const stopSandbox = (name: string) => command('docker', ['rm', '-f', name]).catch(() => {});

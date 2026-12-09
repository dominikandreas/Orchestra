import { join } from 'node:path';
import { chmodSync, chownSync, existsSync, lchownSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, lstatSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dataDir } from './store.js';
import { command } from './git.js';

export type SandboxOptions = {
 cacheKey?: string;
 // Retained for self-release semantics; execution caps are now unified for all sandboxes.
 releaseChecks?: boolean;
 publishPort?: number;
 networkMode?: 'bridge' | 'none';
 extraLabels?: Record<string, string>;
};

export type StartSandboxResult = {
 id?: string;
 imageId?: string;
 publishedPort?: number;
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

export const KILL_EXEC_SCRIPT = [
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

const REAP_EXEC_SH_WRAPPER = [
 'if command -v bash >/dev/null 2>&1; then exec bash -c "$1" _ "$2"; fi;',
 'for p in /proc/[0-9]*; do',
 ' pid=${p#/proc/};',
 ' [ "$pid" = "$$" ] || [ "$pid" = "1" ] && continue;',
 ' if tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -Fxq "ORCHESTRA_EXEC_ID=$2"; then',
 '  kill -KILL "$pid" 2>/dev/null || true;',
 ' fi;',
 'done'
].join(' ');

export async function reapContainerExec(name: string, execId: string): Promise<void> {
 if (!name || !execId) return;
 if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return;
 await command('docker', ['exec', name, 'sh', '-c', REAP_EXEC_SH_WRAPPER, '_', KILL_EXEC_SCRIPT, execId], undefined, 5000).catch(() => {});
}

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

const SANDBOX_INSPECT_FORMAT = '{"Mounts":{{json .Mounts}},"HostConfig":{{json .HostConfig}},"Pid":{{.State.Pid}},"Running":{{.State.Running}},"Id":{{json .Id}},"Image":{{json .Image}}}';

function unescapeMountinfoPath(p: string): string {
 return p.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

export function verifyGitMaskMountinfo(mountinfo: string, expectedKind?: 'file' | 'tmpfs'): void {
 const entries: Array<{ rootField: string; mountPoint: string; mountOpts: string[]; fsType: string }> = [];
 for (const line of mountinfo.split('\n')) {
  if (!line.trim()) continue;
  const sep = line.indexOf(' - ');
  if (sep === -1) continue;
  const left = line.slice(0, sep).split(' ');
  const right = line.slice(sep + 3).split(' ');
  if (left.length < 6 || right.length < 2) continue;
  entries.push({
   rootField: unescapeMountinfoPath(left[3]),
   mountPoint: unescapeMountinfoPath(left[4]),
   mountOpts: left[5].split(',').filter(Boolean),
   fsType: right[0]
  });
 }
 if (entries.length === 0) {
  throw Error('Sandbox Git mask verification failed: empty container mountinfo');
 }
 if (!entries.some((e) => e.mountPoint === '/workspace')) {
  throw Error('Sandbox Git mask verification failed: /workspace is not mounted in container');
 }
 if (entries.some((e) => e.mountPoint === '/orchestra-git' || e.mountPoint.startsWith('/orchestra-git/'))) {
  throw Error('Sandbox Git mask verification failed: /orchestra-git is mounted');
 }
 if (entries.some((e) => e.mountPoint.startsWith('/workspace/.git/'))) {
  throw Error('Sandbox Git mask verification failed: submount exists under /workspace/.git');
 }
 const gitEntries = entries.filter((e) => e.mountPoint === '/workspace/.git');
 if (gitEntries.length === 0) {
  throw Error('Sandbox Git mask verification failed: /workspace/.git is not mounted in container');
 }
 const top = gitEntries[gitEntries.length - 1];
 if (!top.mountOpts.includes('ro') || top.mountOpts.includes('rw')) {
  throw Error('Sandbox Git mask verification failed: /workspace/.git mount is not read-only');
 }
 const isTmpfsMount = top.fsType === 'tmpfs' && top.rootField === '/';
 const isDevNullMount = (top.fsType === 'devtmpfs' || top.fsType === 'tmpfs') && (top.rootField === '/null' || top.rootField === '/dev/null');
 if (expectedKind === 'tmpfs' || (!expectedKind && isTmpfsMount)) {
  if (!isTmpfsMount || !top.mountOpts.includes('noexec') || !top.mountOpts.includes('nosuid') || !top.mountOpts.includes('nodev')) {
   throw Error('Sandbox Git mask verification failed: /workspace/.git tmpfs mount options invalid');
  }
 } else {
  if (!isDevNullMount) {
   throw Error('Sandbox Git mask verification failed: /workspace/.git bind mask is not /dev/null');
  }
 }
}

// Host-side proof that the Git mask is really in place, checked immediately after
// `docker run` returns and before any command runs inside the container. No command
// is executed inside the container itself, preserving the no-exec invariant for
// onboarding/isolated jobs. Inspects both .Mounts and .HostConfig.Tmpfs (plus
// /proc/<pid>/mountinfo when available) so a mount substitution or symlink-swap
// race between check and setup fails closed.
export function verifyGitMaskMounts(
 inspectJson: string,
 workspace: string,
 options: { expectedKind?: 'file' | 'tmpfs'; mountinfo?: string } = {}
): { Id?: string; Image?: string; Mounts: any[]; Tmpfs: Record<string, string> | null; Pid?: number; Running?: boolean } {
 let parsed: any;
 try {
  parsed = JSON.parse(inspectJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('expected inspect object');
 } catch {
  throw Error('Sandbox Git mask verification failed: unreadable container mounts');
 }
 if (parsed.Running === false) {
  throw Error('Sandbox Git mask verification failed: container is not running');
 }
 const mounts = parsed.Mounts;
 if (!Array.isArray(mounts)) {
  throw Error('Sandbox Git mask verification failed: unreadable container mounts');
 }
 if (parsed.HostConfig !== undefined && parsed.HostConfig !== null && (typeof parsed.HostConfig !== 'object' || Array.isArray(parsed.HostConfig))) {
  throw Error('Sandbox Git mask verification failed: unreadable container tmpfs configuration');
 }
 const rawTmpfs = parsed.Tmpfs ?? parsed.HostConfig?.Tmpfs ?? null;
 if (rawTmpfs !== null && (typeof rawTmpfs !== 'object' || Array.isArray(rawTmpfs))) {
  throw Error('Sandbox Git mask verification failed: unreadable container tmpfs configuration');
 }
 const tmpfs: Record<string, string> = rawTmpfs ?? {};
 const gitPath = join(workspace, '.git');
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
 const gitMounts = mounts.filter((m: any) => m?.Destination === '/workspace/.git');
 if (gitMounts.length > 1) {
  throw Error('Sandbox Git mask verification failed: duplicate /workspace/.git mounts');
 }
 const gitMask = gitMounts[0];
 const hasHostTmpfs = Object.prototype.hasOwnProperty.call(tmpfs, '/workspace/.git');
 if (gitMask && hasHostTmpfs) {
  throw Error('Sandbox Git mask verification failed: conflicting /workspace/.git mounts');
 }
 const isReadOnlyMount = (m: any) => m?.RW === false || String(m?.Mode || '').split(',').includes('ro');
 const validBindMask = !!gitMask && gitMask.Type === 'bind' && gitMask.Source === '/dev/null' && isReadOnlyMount(gitMask);
 const validMountTmpfs = !!gitMask && gitMask.Type === 'tmpfs' && isReadOnlyMount(gitMask);
 const hasValidTmpfsOptions = (raw: unknown): boolean => {
  if (typeof raw !== 'string') return false;
  const opts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return opts.includes('ro') && !opts.includes('rw') &&
   opts.includes('noexec') && opts.includes('nosuid') && opts.includes('nodev');
 };
 const validHostTmpfs = hasHostTmpfs && hasValidTmpfsOptions(tmpfs['/workspace/.git']);

 if (options.expectedKind === 'file') {
  if (!validBindMask || hasHostTmpfs) {
   throw Error('Sandbox Git mask verification failed: /workspace/.git is not a read-only mask');
  }
 } else if (options.expectedKind === 'tmpfs') {
  if (!(validHostTmpfs || validMountTmpfs) || (gitMask && !validMountTmpfs)) {
   throw Error('Sandbox Git mask verification failed: /workspace/.git is not a read-only mask');
  }
 } else if (!(validBindMask || validHostTmpfs || validMountTmpfs)) {
  throw Error('Sandbox Git mask verification failed: /workspace/.git is not a read-only mask');
 }
 if (options.mountinfo !== undefined) {
  verifyGitMaskMountinfo(options.mountinfo, options.expectedKind);
 }
 return {
  Id: typeof parsed.Id === 'string' ? parsed.Id : undefined,
  Image: typeof parsed.Image === 'string' && parsed.Image ? parsed.Image : undefined,
  Mounts: mounts,
  Tmpfs: rawTmpfs,
  Pid: parsed.Pid,
  Running: parsed.Running
 };
}

export async function verifyContainerProcMountinfo(
 name: string,
 inspected: { Id?: string; Pid?: number },
 expectedKind: 'file' | 'tmpfs',
 options: {
  procRoot?: string;
  inspectState?: () => Promise<{ running: boolean; pid: number }>;
 } = {}
): Promise<void> {
 if (typeof inspected.Pid !== 'number' || inspected.Pid <= 0) return;
 const procRoot = options.procRoot ?? '/proc';
 if (procRoot === '/proc' && !existsSync('/proc/self/mountinfo')) return;

 const inspectState = options.inspectState ?? (async () => {
  const out = await command(
   'docker',
   ['inspect', '--format', '{{.State.Running}} {{.State.Pid}}', name],
   undefined,
   10000
  ).catch(() => '');
  const [runningRaw, pidRaw] = out.trim().split(/\s+/);
  return { running: runningRaw === 'true', pid: Number(pidRaw) || 0 };
 });

 const pidDir = join(procRoot, String(inspected.Pid));
 const hasContainerId = typeof inspected.Id === 'string' && inspected.Id.length > 0;
 if (hasContainerId) {
  let cgroup: string;
  try {
   cgroup = readFileSync(join(pidDir, 'cgroup'), 'utf8');
  } catch (e: any) {
   if (e?.code === 'ENOENT' || e?.code === 'EACCES') {
    const state = await inspectState();
    if (!state.running || state.pid !== inspected.Pid) {
     throw Error('Sandbox Git mask verification failed: container exited during verification');
    }
    // Separate PID namespace (e.g. Docker-out-of-Docker) or hidepid /proc:
    // host /proc/<pid> is unreachable without docker exec, which the no-exec
    // invariant prohibits; rely on docker inspect and host lstat/realpath checks.
    return;
   }
   throw e;
  }
  if (!cgroup.includes(inspected.Id!)) {
   const state = await inspectState();
   if (!state.running || state.pid !== inspected.Pid) {
    throw Error('Sandbox Git mask verification failed: container exited during verification');
   }
   // Local /proc/<pid> belongs to an unrelated process (PID namespace mismatch);
   // never validate another process's mountinfo.
   return;
  }
 }

 let mountinfo: string;
 try {
  mountinfo = readFileSync(join(pidDir, 'mountinfo'), 'utf8');
 } catch (e: any) {
  if (e?.code === 'ENOENT') {
   const state = await inspectState();
   if (!state.running || state.pid !== inspected.Pid) {
    throw Error('Sandbox Git mask verification failed: container exited during verification');
   }
   if (!hasContainerId) return;
   throw Error('Sandbox Git mask verification failed: container mountinfo unavailable');
  }
  if (e?.code === 'EACCES') {
   if (hasContainerId) {
    throw Error('Sandbox Git mask verification failed: permission denied reading container mountinfo');
   }
   const state = await inspectState();
   if (!state.running || state.pid !== inspected.Pid) {
    throw Error('Sandbox Git mask verification failed: container exited during verification');
   }
   return;
  }
  throw e;
 }
 verifyGitMaskMountinfo(mountinfo, expectedKind);
}

function validateSandboxOptions(options: SandboxOptions): void {
 if (options.networkMode !== undefined && options.networkMode !== 'bridge' && options.networkMode !== 'none') {
  throw Error('Invalid sandbox networkMode');
 }
 if (options.publishPort !== undefined) {
  if (!Number.isInteger(options.publishPort) || options.publishPort < 1 || options.publishPort > 65535) {
   throw Error('Invalid publishPort');
  }
  if (options.networkMode === 'none') {
   throw Error('publishPort cannot be used when networkMode is none');
  }
 }
 if (options.extraLabels !== undefined) {
  if (!options.extraLabels || typeof options.extraLabels !== 'object' || Array.isArray(options.extraLabels)) {
   throw Error('Invalid container extraLabels');
  }
  for (const [key, val] of Object.entries(options.extraLabels)) {
   if (!/^[a-zA-Z0-9._/-]+$/.test(key) || key === 'relay.managed') {
    throw Error('Invalid container label key');
   }
   if (typeof val !== 'string' || /[\0\r\n]/.test(val)) {
    throw Error('Invalid container label value');
   }
  }
 }
}

export async function startSandbox(name: string, path: string, image: string, readOnly = false, options: SandboxOptions = {}): Promise<StartSandboxResult> {
 if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/.test(image)) throw Error('Invalid container image');
 if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw Error('Invalid container name');
 validateSandboxOptions(options);
 const workspace = realpathSync(path);
 assertMountSafe(workspace);
 return withSandboxLocks([`path:${workspace}`, `name:${name}`], () => startSandboxLocked(name, workspace, image, readOnly, options));
}

function assertMountSafe(p: string) {
 // --mount takes a comma-separated key=value list: a comma/newline would inject mount options.
 if (/[,\n\r\0]/.test(p)) throw Error('Unsupported characters in sandbox path');
}

async function startSandboxLocked(name: string, workspace: string, image: string, readOnly: boolean, options: SandboxOptions): Promise<StartSandboxResult> {
 // Never mount host Git metadata: config masks do not hide worktree configs,
 // hooks, alternate object stores, or arbitrary credential-bearing files.
 // Until a safe scoped Git view exists, Git is unavailable inside sandboxes.
 //
 // /workspace/.git is ALWAYS covered by an empty read-only mount whose type
 // matches the host entry (docker cannot bind a dir over a file or vice versa):
 //   directory -> read-only tmpfs;
 //   missing -> read-only tmpfs (startSandboxLocked itself never creates host
 //     .git metadata; on a writable bind mount runc creates at most an empty
 //     .git mountpoint directory on the host to attach the tmpfs);
 //   file -> read-only bind of /dev/null;
 //   symlink / other -> rejected (a mount through a symlink cannot be guaranteed).
 // Existing host Git metadata is never modified: no .git entry is populated,
 // replaced, or removed here.
 if (realpathSync(workspace) !== workspace) throw Error('Sandbox path changed while starting');
 const gitPath = join(workspace, '.git');
 const metadata = lstatOrNull(gitPath);
 if (metadata && (metadata.isSymbolicLink() || (!metadata.isFile() && !metadata.isDirectory()))) throw Error('Unsupported sandbox Git metadata');
 const expectedKind: 'file' | 'tmpfs' = metadata?.isFile() ? 'file' : 'tmpfs';
 const { uid, gid } = sandboxUserIds();
 const extraLabelArgs: string[] = [];
 if (options.extraLabels) {
  for (const [k, v] of Object.entries(options.extraLabels)) {
   extraLabelArgs.push('--label', `${k}=${v}`);
  }
 }
 const args = [
  'run', '-d', '--name', name, '--label', 'relay.managed=true',
  ...extraLabelArgs,
  ...(options.networkMode === 'none' ? ['--network=none'] : []),
  ...(options.publishPort !== undefined ? ['-p', `127.0.0.1::${options.publishPort}`] : []),
  '--cap-drop=ALL', '--security-opt=no-new-privileges',
  // --init reaps zombies (sleep infinity as PID 1 never reaps); 1024 pids + 4g headroom for parallel bun forks.
  '--init', '--pids-limit=1024',
  '--memory=4g', '--cpus=2',
  '--user', `${uid}:${gid}`,
  '--mount', `type=bind,source=${workspace},target=/workspace${readOnly ? ',readonly' : ''}`,
  ...(expectedKind === 'tmpfs'
   ? ['--tmpfs', '/workspace/.git:ro,noexec,nosuid,nodev']
   : ['--mount', 'type=bind,source=/dev/null,target=/workspace/.git,readonly']),
  '--workdir', '/workspace',
  '--env', 'HOME=/tmp'
 ];
 if (!readOnly) {
  const cacheKey = sanitizeCacheKey(options.cacheKey);
  const bunCacheRoot = join(dataDir, 'bun-cache');
  const bunCacheDir = join(bunCacheRoot, cacheKey);
  const npmCacheRoot = join(dataDir, 'npm-cache');
  const npmCacheDir = join(npmCacheRoot, cacheKey);
  for (const [cacheRoot, cacheDir] of [[bunCacheRoot, bunCacheDir], [npmCacheRoot, npmCacheDir]] as const) {
   assertMountSafe(cacheDir);
   mkdirSync(cacheRoot, { recursive: true, mode: 0o755 });
   mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
   chmodSync(cacheRoot, 0o755);
   chmodSync(cacheDir, 0o700);
   if (process.getuid?.() === 0 || statSync(cacheDir).uid !== uid) {
    if (statSync(cacheRoot).uid === 0) chownSync(cacheRoot, uid, gid);
    chownRecursive(cacheDir, uid, gid);
   }
  }
  args.push(
   '--mount', `type=bind,source=${bunCacheDir},target=/bun-cache`,
   '--env', 'BUN_INSTALL_CACHE_DIR=/bun-cache',
   '--mount', `type=bind,source=${npmCacheDir},target=/npm-cache`,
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
 try {
  await command('docker', args, undefined, 180000);
 } catch (e) {
  await stopSandbox(name);
  throw e;
 }
 // Fail closed: prove the mask is really in place before anything runs.
 let inspected!: ReturnType<typeof verifyGitMaskMounts>;
 try {
  const inspectJson = await command('docker', ['inspect', '--format', SANDBOX_INSPECT_FORMAT, name], undefined, 20000);
  inspected = verifyGitMaskMounts(inspectJson, workspace, { expectedKind });
  await verifyContainerProcMountinfo(name, inspected, expectedKind);
  if (realpathSync(workspace) !== workspace) {
   throw Error('Sandbox Git mask verification failed: sandbox path changed while starting');
  }
  const after = lstatOrNull(gitPath);
  if (after?.isSymbolicLink()) {
   throw Error('Sandbox Git mask verification failed: host .git became a symlink');
  }
  if (metadata) {
   if (!after || after.ino !== metadata.ino || after.dev !== metadata.dev ||
       after.isFile() !== metadata.isFile() || after.isDirectory() !== metadata.isDirectory()) {
    throw Error('Sandbox Git mask verification failed: host .git changed while starting');
   }
  } else if (after && (!after.isDirectory() || readdirSync(gitPath).length > 0)) {
   // On a writable bind mount, runc creates an empty .git mountpoint directory
   // to attach --tmpfs; reject any file, symlink, or non-empty directory.
   throw Error('Sandbox Git mask verification failed: host .git appeared while starting');
  }
 } catch (e) {
  await stopSandbox(name);
  throw e instanceof Error && e.message.startsWith('Sandbox Git mask verification failed')
   ? e : Error(`Sandbox Git mask verification failed: ${String(e)}`);
 }
 let publishedPort: number | undefined;
 if (options.publishPort !== undefined) {
  try {
   const portOut = await command('docker', ['port', name, `${options.publishPort}/tcp`], undefined, 10000);
   const lines = portOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
   const line = lines.find((l) => l.startsWith('127.0.0.1:')) || lines[0] || '';
   const match = line.match(/:(\d+)$/);
   const parsedPort = match ? Number(match[1]) : NaN;
   if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw Error(`Unable to resolve published port for ${name}:${options.publishPort}`);
   }
   publishedPort = parsedPort;
  } catch (e) {
   await stopSandbox(name);
   throw e instanceof Error ? e : Error(String(e));
  }
 }
 return {
  id: inspected.Id,
  imageId: inspected.Image,
  ...(publishedPort !== undefined ? { publishedPort } : {})
 };
}

function lstatOrNull(p: string) {
 try { return lstatSync(p); } catch (e: any) { if (e?.code === 'ENOENT') return null; throw e; }
}

export const stopSandbox = (name: string) => command('docker', ['rm', '-f', name]).catch(() => {});

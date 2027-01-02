import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { put, del, dataDir, type Row } from './store.js';
import { defaultSandboxImage } from './sandbox-image.js';

export type ProcessFailureKind = 'aborted' | 'timeout' | 'output_limit' | 'spawn_error' | 'tracking_error';

export type ProcessExecutionResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  failureKind?: ProcessFailureKind;
  failureMessage?: string;
};

export const delay = (n: number) => new Promise<void>((r) => setTimeout(r, n));

export function procStat(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'),
    fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
}

export function groupAlive(pid: number) {
  return readdirSync('/proc').some((id) => {
    if (!/^\d+$/.test(id)) return false;
    try {
      const s = procStat(Number(id));
      return s.group === pid && s.session === pid && s.state !== 'Z';
    } catch {
      return false;
    }
  });
}

export async function stopTrackedProcess(row: Row) {
  // Boot ID and leader start time prevent signalling a recycled PID. Descendants retain the session ID.
  if (readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== row.bootId) return;
  try {
    if (procStat(row.pid).start !== row.start) return;
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!groupAlive(row.pid)) return;
  try {
    process.kill(-row.pid, 'SIGKILL');
  } catch (e: any) {
    if (e.code !== 'ESRCH') throw e;
  }
  for (let i = 0; i < 100 && groupAlive(row.pid); i++) await delay(20);
  if (groupAlive(row.pid)) throw Error('Approved host process group could not be stopped; checkout quarantined');
}

export async function removeContainer(name: string) {
  try {
    await executeProcess('docker', ['rm', '-f', name], dataDir, new AbortController().signal, 10000);
  } catch (e) {
    if (!/No such container/i.test(String(e))) throw e;
  }
}

/** Sanitized host env is defense in depth, NOT a sandbox against same-UID access.
 * Approved host processes wait on a stdin gate until their process group is durably recorded.
 */
export function executeProcessDetailed(
  exe: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeout: number,
  onData?: (text: string) => void,
  turnId?: string
): Promise<ProcessExecutionResult> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      return resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        output: '',
        failureKind: 'aborted',
        failureMessage: 'Execution cancelled'
      });
    }
    // A tracked command cannot execute side effects in the spawn→SQLite crash window.
    const p = spawn(
      turnId ? '/bin/bash' : exe,
      turnId ? ['--noprofile', '--norc', '-c', 'IFS= read -r ready || exit; exec "$@"', 'workspace-gate', exe, ...args] : args,
      {
        cwd,
        detached: true,
        env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8' },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
    let stdout = '',
      stderr = '',
      out = '',
      failureKind: ProcessFailureKind | undefined,
      failureMessage = '',
      outputBytes = 0,
      tracked: Row | undefined,
      settled = false;
    const finish = (result: ProcessExecutionResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const stop = (kind: ProcessFailureKind, msg: string) => {
      if (!failureKind) {
        failureKind = signal.aborted ? 'aborted' : kind;
        failureMessage = signal.aborted ? 'Execution cancelled' : msg;
      }
      try {
        process.kill(-p.pid!, 'SIGKILL');
      } catch {
        try {
          p.kill('SIGKILL');
        } catch {}
      }
    };
    const onTimeout = () => stop('timeout', 'Execution timed out');
    const onAbort = () => stop('aborted', 'Execution cancelled');
    const timer = setTimeout(onTimeout, timeout);
    signal.addEventListener('abort', onAbort, { once: true });
    p.once('spawn', () => {
      if (!turnId) {
        p.stdin.end();
        return;
      }
      try {
        tracked = put('workspaceProcesses', {
          id: randomUUID(),
          turnId,
          pid: p.pid,
          bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
          start: procStat(p.pid!).start
        });
        p.stdin.end('run\n');
      } catch (e) {
        failureKind = 'tracking_error';
        failureMessage = String(e);
        try {
          process.kill(-p.pid!, 'SIGKILL');
        } catch {}
      }
    });
    p.stdin.on('error', () => {});
    const consume = (stream: 'stdout' | 'stderr', b: Buffer) => {
      outputBytes += b.length;
      if (outputBytes > 131072) {
        stop('output_limit', 'Command output limit exceeded (128 KiB)');
        return;
      }
      const text = b.toString();
      if (stream === 'stdout') stdout = (stdout + text).slice(-100000);
      else stderr = (stderr + text).slice(-100000);
      out = (out + text).slice(-100000);
      onData?.(text.slice(0, 16000));
    };
    p.stdout.on('data', (b: Buffer) => consume('stdout', b));
    p.stderr.on('data', (b: Buffer) => consume('stderr', b));
    p.on('error', (e) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      finish({
        exitCode: null,
        stdout,
        stderr,
        output: out,
        failureKind: failureKind || 'spawn_error',
        failureMessage: failureMessage || (e instanceof Error ? e.message : String(e))
      });
    });
    p.on('close', async (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      try {
        if (tracked) {
          await stopTrackedProcess(tracked);
          del('workspaceProcesses', tracked.id);
        }
        finish({
          exitCode: code,
          stdout,
          stderr,
          output: out,
          ...(failureKind ? { failureKind, failureMessage } : {})
        });
      } catch (e) {
        finish({
          exitCode: code,
          stdout,
          stderr,
          output: out,
          failureKind: 'tracking_error',
          failureMessage: e instanceof Error ? e.message : String(e)
        });
      }
    });
  });
}

export async function executeProcess(
  exe: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeout: number,
  onData?: (text: string) => void,
  turnId?: string
): Promise<string> {
  const res = await executeProcessDetailed(exe, args, cwd, signal, timeout, onData, turnId);
  if (res.failureKind) throw Error(res.failureMessage || 'Execution failed');
  if (res.exitCode !== 0) throw Error(`Command exited ${res.exitCode}: ${res.output}`);
  return res.output;
}

const SANDBOX_AVAILABILITY_TTL_MS = 30_000;
let sandboxCache: { result: { available: boolean; reason: string }; expiresAt: number; pathKey: string } | null = null;
let sandboxInFlight: { promise: Promise<{ available: boolean; reason: string }>; pathKey: string } | null = null;
let sandboxProbeGeneration = 0;

export function resetSandboxAvailabilityCacheForTest() {
  sandboxProbeGeneration++;
  sandboxCache = null;
  sandboxInFlight = null;
}

export function expireSandboxAvailabilityCacheForTest() {
  if (sandboxCache) {
    sandboxCache = { ...sandboxCache, expiresAt: 0 };
  }
}

function startSandboxProbe(pathKey: string): Promise<{ available: boolean; reason: string }> {
  const probeGen = ++sandboxProbeGeneration;
  const promise = (async () => {
    const c = new AbortController();
    let result: { available: boolean; reason: string };
    try {
      await executeProcess('docker', ['info', '--format', '{{.ServerVersion}}'], dataDir, c.signal, 5000);
      await executeProcess('docker', ['image', 'inspect', defaultSandboxImage()], dataDir, c.signal, 5000);
      result = { available: true, reason: `Docker available; network-disabled ${defaultSandboxImage()} sandbox` };
    } catch (e) {
      result = { available: false, reason: `Sandbox unavailable (no host fallback): ${String(e)}` };
    }
    if (probeGen === sandboxProbeGeneration && (process.env.PATH || '') === pathKey) {
      sandboxCache = { result, expiresAt: Date.now() + SANDBOX_AVAILABILITY_TTL_MS, pathKey };
    }
    return result;
  })().finally(() => {
    if (sandboxInFlight?.promise === promise) sandboxInFlight = null;
  });
  sandboxInFlight = { promise, pathKey };
  return promise;
}

export async function sandboxAvailability(options?: { refresh?: boolean }) {
  const pathKey = process.env.PATH || '';
  if (!options?.refresh && sandboxCache && sandboxCache.pathKey === pathKey) {
    if (Date.now() < sandboxCache.expiresAt) {
      return sandboxCache.result;
    }
    // Stale-while-revalidate: return cached value immediately and trigger a single-flight background refresh.
    if (!sandboxInFlight || sandboxInFlight.pathKey !== pathKey) {
      void startSandboxProbe(pathKey).catch(() => {});
    }
    return sandboxCache.result;
  }
  if (!options?.refresh && sandboxInFlight && sandboxInFlight.pathKey === pathKey) {
    return sandboxInFlight.promise;
  }
  return await startSandboxProbe(pathKey);
}

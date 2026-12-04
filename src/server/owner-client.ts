import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import { resolveDataDir } from './data-dir.js';

// Deliberately free of store imports: the CLI must be able to talk to a running
// owner without opening the database, and workers use this for every mutation.
export type OwnerAuth = { kind: 'job'; jobId: string; token: string } | { kind: 'cli'; token: string };

export class OwnerUnavailableError extends Error {
  outcomeUnknown: boolean;
  constructor(message: string, outcomeUnknown = false) {
    super(message);
    this.name = 'OwnerUnavailableError';
    this.outcomeUnknown = outcomeUnknown;
  }
}
export class OwnerRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'OwnerRequestError';
    this.status = status;
  }
}

// Defined here (store-free) so the CLI can locate the token without importing the store.
export const CLI_TOKEN_FILE = 'owner-cli.token';
export const MAX_IPC_LINE = 4 * 1024 * 1024;
const SOCKET_PATH_LIMIT = 100; // sun_path is 104-108 bytes depending on platform

/** Deterministic socket location for a lock-holding owner. */
export function ownerSocketPath(dataDir: string): string {
  const direct = join(dataDir, 'owner.sock');
  if (Buffer.byteLength(direct) <= SOCKET_PATH_LIMIT) return direct;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return join(tmpdir(), 'orchestra-' + uid + '-' + createHash('sha256').update(dataDir).digest('hex').slice(0, 12), 's');
}

/** Verifies a socket directory is ours and private before trusting a socket in it. */
export function assertPrivateSocketDir(dir: string): void {
  const st = lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
    throw new OwnerUnavailableError('Owner socket directory is not private: ' + dir);
  }
}

export function readOwnerInfo(dataDir = resolveDataDir()): { pid?: number; socket?: string; role?: string } | undefined {
  try { return JSON.parse(readFileSync(join(dataDir, 'owner.json'), 'utf8')); } catch { return undefined; }
}

export function jobAuthFromEnv(env: NodeJS.ProcessEnv = process.env): { auth: OwnerAuth; socket: string } {
  const jobId = env.ORCHESTRA_JOB_ID;
  const token = env.ORCHESTRA_JOB_TOKEN;
  const socket = env.ORCHESTRA_OWNER_SOCKET;
  if (!jobId || !token || !socket) throw new OwnerUnavailableError('No owner capability for this process (fail closed)');
  return { auth: { kind: 'job', jobId, token }, socket };
}

/** Convenience wrapper for isolated workers: job-scoped capability from the environment. */
export function workerCall<T = any>(op: string, args: unknown = {}, timeoutMs?: number): Promise<T> {
  const { auth, socket } = jobAuthFromEnv();
  return ownerCall<T>(socket, auth, op, args, timeoutMs);
}

/** Line-delimited JSON RPC over the owner unix socket. Rejects unknown/stale/cross-job requests. */
export function ownerCall<T = any>(socketPath: string, auth: OwnerAuth, op: string, args: unknown = {}, timeoutMs = 30000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} fn(); } };
    const timer = setTimeout(() => finish(() => reject(new OwnerUnavailableError(`Owner IPC timed out (${op}); outcome unknown`, true))), timeoutMs);
    (timer as any).unref?.();
    let sock: net.Socket;
    try {
      const dir = join(socketPath, '..');
      try { assertPrivateSocketDir(dir); } catch (e) { clearTimeout(timer); reject(e); return; }
      sock = net.createConnection(socketPath);
    } catch (e) { clearTimeout(timer); reject(new OwnerUnavailableError('Cannot connect to owner: ' + String(e))); return; }
    let buf = '';
    sock.on('error', (e) => { clearTimeout(timer); finish(() => reject(new OwnerUnavailableError('Owner IPC unavailable: ' + String((e as Error).message || e), true))); });
    sock.on('connect', () => {
      const line = JSON.stringify({ v: 1, id: randomUUID(), auth, op, args }) + '\n';
      if (Buffer.byteLength(line) > MAX_IPC_LINE) { clearTimeout(timer); finish(() => reject(new OwnerRequestError('Request too large', 413))); return; }
      sock.write(line);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length > MAX_IPC_LINE + 1024) { clearTimeout(timer); finish(() => reject(new OwnerRequestError('Response too large', 502))); return; }
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const line = buf.slice(0, i);
      clearTimeout(timer);
      let msg: any;
      try { msg = JSON.parse(line); } catch { finish(() => reject(new OwnerRequestError('Bad owner response', 502))); return; }
      if (msg && msg.ok) finish(() => resolve(msg.result as T));
      else finish(() => reject(new OwnerRequestError(String(msg?.error || 'Owner request failed'), Number(msg?.status) || 500)));
    });
  });
}

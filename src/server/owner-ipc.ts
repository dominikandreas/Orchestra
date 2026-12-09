/**
 * Authenticated local owner IPC server (Phase 1A approved decision 1).
 *
 * The single authoritative owner process per data directory listens on a unix
 * socket (mode 0600, directory 0700). Workers hold per-job capability tokens
 * (see owner-caps.ts) and may only mutate their own job's records; the CLI
 * holds a file token readable only by the OS user. Direct SQLite writers that
 * bypass this are outside the threat model (data dir is 0700).
 *
 * Crash/retry semantics: every op is synchronous and transactional where it
 * mutates; a lost acknowledgment has outcome-unknown semantics and the client
 * must surface that (see OwnerUnavailableError outcomeUnknown). Ops are
 * idempotent by construction except proposeHostAction, which creates a new
 * action id per accepted call — duplicates after a lost ack create a second
 * proposal rather than silently executing twice (execution still requires an
 * explicit admin approval of that id).
 */
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { all, canOperate, decrypt, del, encrypt, event, get, issueInvite, put, transaction } from './store.js';
import { proposeAction } from './admin-control.js';
import { saveConnectionDraft } from './external.js';
import { revokeJobCapability, verifyJobCapability } from './owner-caps.js';
import { usable } from './providers.js';
import { MAX_IPC_LINE, CLI_TOKEN_FILE } from './owner-client.js';

export { CLI_TOKEN_FILE };

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

type JobOp = 'ping' | 'putResource' | 'putWorkflow' | 'proposeHostAction' | 'proposeConnectionDraft' | 'jobEvent' | 'credentialLease' | 'credentialCommit' | 'credentialRelease' | 'credentialDelete';
const JOB_OPS: ReadonlySet<string> = new Set<JobOp>(['ping', 'putResource', 'putWorkflow', 'proposeHostAction', 'proposeConnectionDraft', 'jobEvent', 'credentialLease', 'credentialCommit', 'credentialRelease', 'credentialDelete']);
type CliOp = 'ping' | 'invite' | 'recover' | 'revokeDevice' | 'listUsers';
const CLI_OPS: ReadonlySet<string> = new Set<CliOp>(['ping', 'invite', 'recover', 'revokeDevice', 'listUsers']);

const JOB_EVENT_TYPES: ReadonlySet<string> = new Set(['notice', 'action_proposed', 'warning']);

// Worker credential mutations (OAuth refresh persistence, login/logout) run
// through a lease so a read-only worker never writes SQLite directly, while
// serialized read/modify/write semantics are preserved without sending
// callbacks over IPC:
//   1. credentialLease — the owner takes the per-connection lock and returns
//      the current credential plus a single-use lease token (fail-fast 409
//      while another lease is live; the worker retries with backoff).
//   2. The worker runs its modify callback locally (including any network
//      refresh) against the leased base credential.
//   3. credentialCommit — the owner verifies the lease is still live and the
//      base is unchanged (a newer credential is never overwritten), persists
//      the update, and releases the lock. A changed base fails with 409/410
//      so the worker retries from a fresh lease; its callback then observes
//      the fresh credential, mirroring double-checked locking.
// credentialRelease drops a lease without writing; credentialDelete serializes
// a logout against live leases. Leases expire so crashed workers cannot wedge
// a connection. Every rejection carries a fixed message with ids only — never
// credential material.
const CREDENTIAL_LEASE_TTL_MS = 120000;
const credentialLockKey = (connectionId: string) => `credential:${connectionId}`;
const credentialBaseHash = (secret: unknown) => !secret ? '' : createHash('sha256').update(String(secret), 'utf8').digest('hex');

function credentialScope(cap: JobCapability, args: any): { connection: any } {
 const connectionId = String(args?.connectionId || '');
 const providerId = String(args?.providerId || '');
 if (!connectionId || connectionId.length > 200) throw Object.assign(Error('Connection required'), { statusCode: 400 });
 // Bound to the capability's own connection: a worker cannot touch any other connection.
 if (!cap.connectionId || connectionId !== cap.connectionId) throw Object.assign(Error('Stale or cross-job request rejected'), { statusCode: 403 });
 const job = get('jobs', cap.jobId);
 if (!job || job.connectionId !== connectionId) throw Object.assign(Error('Stale or cross-job request rejected'), { statusCode: 403 });
 const jobAuthor = get('users', job.authorId);
 if (!jobAuthor || jobAuthor.disabled || !job.projectId || !get('projects', job.projectId) || !canOperate(jobAuthor, job.projectId)) {
  throw Object.assign(Error('Job owner access was revoked'), { statusCode: 403 });
 }
 // Live connection access: a revoked, unshared or disconnected connection stops worker writes.
 const connection = usable(connectionId, job.authorId, job.projectId);
 if (!connection) throw Object.assign(Error('Connection is missing or access was revoked'), { statusCode: 403 });
 if (!providerId || providerId !== connection.provider) throw Object.assign(Error('Credential provider mismatch'), { statusCode: 403 });
 return { connection };
}

function credentialLease(cap: JobCapability, args: any): unknown {
 const { connection } = credentialScope(cap, args);
 return transaction(() => {
  const key = credentialLockKey(connection.id);
  const live = get('locks', key);
  if (live && Number(live.expires) > Date.now()) throw Object.assign(Error('Credential is busy; retry shortly'), { statusCode: 409 });
  const leaseId = randomBytes(16).toString('hex');
  const secret = connection.secret ? String(connection.secret) : '';
  put('locks', { id: key, owner: leaseId, expires: Date.now() + CREDENTIAL_LEASE_TTL_MS, jobId: cap.jobId, baseHash: credentialBaseHash(secret) });
  let credential: unknown = null;
  try {
   credential = secret ? decrypt(secret) : null;
  } catch {
   throw Object.assign(Error('Credential store is unavailable'), { statusCode: 500 });
  }
  return { leaseId, expiresAt: Date.now() + CREDENTIAL_LEASE_TTL_MS, credential };
 });
}

function isStorableCredential(v: unknown): boolean {
 if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
 const t = (v as any).type;
 return t === 'api_key' || t === 'oauth';
}

function credentialCommit(cap: JobCapability, args: any): unknown {
 const { connection } = credentialScope(cap, args);
 const leaseId = String(args?.leaseId || '');
 const changed = args?.changed === true;
 const next = args?.next ?? null;
 if (!leaseId) throw Object.assign(Error('Credential lease expired or revoked; retry the operation'), { statusCode: 410 });
 if (changed && !isStorableCredential(next)) throw Object.assign(Error('Credential update is invalid'), { statusCode: 400 });
 return transaction(() => {
  const key = credentialLockKey(connection.id);
  const lock = get('locks', key);
  if (!lock || lock.owner !== leaseId || lock.jobId !== cap.jobId || Number(lock.expires) <= Date.now()) {
   throw Object.assign(Error('Credential lease expired or revoked; retry the operation'), { statusCode: 410 });
  }
  const current = get('connections', connection.id);
  if (!current) throw Object.assign(Error('Connection revoked'), { statusCode: 410 });
  const currentSecret = current.secret ? String(current.secret) : '';
  if (credentialBaseHash(currentSecret) !== String(lock.baseHash || '')) {
   throw Object.assign(Error('Credential changed since lease; retry the operation'), { statusCode: 409 });
  }
  let currentCredential: unknown = null;
  try {
   currentCredential = currentSecret ? decrypt(currentSecret) : null;
  } catch {
   throw Object.assign(Error('Credential store is unavailable'), { statusCode: 500 });
  }
  if (changed && next) {
   // Never overwrite a newer credential: an OAuth result must extend expiry
   // beyond what is stored; any concurrent change already failed above.
   const cc: any = currentCredential;
   const nx: any = next;
   if (cc?.type === 'oauth' && nx?.type === 'oauth' && Number(cc.expires) > Number(nx.expires)) {
    throw Object.assign(Error('Credential changed since lease; retry the operation'), { statusCode: 409 });
   }
   put('connections', { ...current, secret: encrypt(next), status: 'connected' });
  }
  if (get('locks', key)?.owner === leaseId) del('locks', key);
  return { credential: changed && next ? next : currentCredential, changed: Boolean(changed && next) };
 });
}

function credentialRelease(cap: JobCapability, args: any): unknown {
 const { connection } = credentialScope(cap, args);
 const leaseId = String(args?.leaseId || '');
 if (!leaseId) return { ok: true };
 return transaction(() => {
  const key = credentialLockKey(connection.id);
  const lock = get('locks', key);
  // Only the lease holder may release; anything else is a no-op so a worker
  // whose lease expired (or was never granted) cannot disturb the new holder.
  if (lock && lock.owner === leaseId && lock.jobId === cap.jobId) del('locks', key);
  return { ok: true };
 });
}

function credentialDelete(cap: JobCapability, args: any): unknown {
 const { connection } = credentialScope(cap, args);
 return transaction(() => {
  const live = get('locks', credentialLockKey(connection.id));
  if (live && Number(live.expires) > Date.now()) throw Object.assign(Error('Credential is busy; retry shortly'), { statusCode: 409 });
  const current = get('connections', connection.id);
  if (!current) throw Object.assign(Error('Connection revoked'), { statusCode: 410 });
  put('connections', { ...current, secret: null, status: 'disconnected' });
  return { ok: true };
 });
}

function jobOp(cap: JobCapability, op: string, args: any): unknown {
  if (!JOB_OPS.has(op)) throw Object.assign(Error(`Unknown job op: ${op}`), { statusCode: 400 });
  if (op === 'ping') return { ok: true, jobId: cap.jobId };
 if (op === 'credentialLease') return credentialLease(cap, args);
 if (op === 'credentialCommit') return credentialCommit(cap, args);
 if (op === 'credentialRelease') return credentialRelease(cap, args);
 if (op === 'credentialDelete') return credentialDelete(cap, args);
 const capJobId = cap.jobId;
  const job = get('jobs', capJobId);
  if (!job) throw Object.assign(Error('Job not found'), { statusCode: 404 });
  // The capability identifies the execution; live access is re-validated here so
  // a revoked author or project change stops worker writes immediately.
  const jobAuthor = get('users', job.authorId);
  if (!jobAuthor || jobAuthor.disabled || !job.projectId || !get('projects', job.projectId) || !canOperate(jobAuthor, job.projectId)) {
    throw Object.assign(Error('Job owner access was revoked'), { statusCode: 403 });
  }
  if (op === 'proposeConnectionDraft') {
    // Bound to the capability's own deployment: a worker cannot draft for another job's deployment.
    const deploymentId = String(args?.deploymentId || '');
    if (!job.deploymentId || deploymentId !== job.deploymentId) {
      throw Object.assign(Error('Stale or cross-job request rejected'), { statusCode: 403 });
    }
    // saveConnectionDraft re-validates the admin author, the live job linkage and
    // the draft schema inside its own transaction.
    return saveConnectionDraft(job.deploymentId, { content: args?.content, notes: args?.notes, checkoutPaths: args?.checkoutPaths }, jobAuthor, capJobId);
  }
  if (op === 'jobEvent') {
    const type = String(args?.type || '');
    if (!JOB_EVENT_TYPES.has(type)) throw Object.assign(Error(`Event type not allowed: ${type}`), { statusCode: 403 });
    const data = args?.data ?? {};
    if (data !== null && typeof data !== 'object') throw Object.assign(Error('Event data must be an object'), { statusCode: 400 });
    event(capJobId, type, data);
    return { ok: true };
  }
  if (op === 'putResource') {
    const name = String(args?.name || '').trim();
    if (!name || name.length > 200) throw Object.assign(Error('Resource name required (max 200)'), { statusCode: 400 });
    const content = String(args?.content ?? '');
    if (content.length > 200000) throw Object.assign(Error('Resource content too large'), { statusCode: 413 });
    const repo = job.repoId ? get('repos', job.repoId) : undefined;
    const projectId = String(repo?.projectId || job.projectId || '');
    if (!projectId) throw Object.assign(Error('Job has no project'), { statusCode: 400 });
    const version = all('resources').filter((r) => r.projectId === projectId && r.name === name).length + 1;
    const row = put('resources', {
      name, content, projectId, authorId: job.authorId, active: false, version, jobId: capJobId,
    });
    return { id: row.id };
  }
  if (op === 'putWorkflow') {
    const name = String(args?.name || '').trim();
    if (!name || name.length > 200) throw Object.assign(Error('Workflow name required (max 200)'), { statusCode: 400 });
    const intervalMinutes = Math.min(Math.max(1, Number(args?.intervalMinutes) || 60), 24 * 60);
    const prompt = String(args?.prompt ?? '').slice(0, 20000);
    const repo = job.repoId ? get('repos', job.repoId) : undefined;
    const link: Record<string, string> = {};
    for (const k of ['workspaceSessionId', 'workspaceTurnId', 'projectThreadId', 'parentProjectThreadId', 'parentThreadId', 'parentRunId', 'projectRunId']) {
      const v = (args as any)?.[k];
      if (typeof v === 'string' && v.length > 0 && v.length <= 200) link[k] = v;
    }
    const row = put('workflows', {
      name, prompt, projectId: repo?.projectId || job.projectId, repoId: job.repoId,
      authorId: job.authorId, enabled: false, autonomy: 'prepare',
      intervalMinutes, nextRun: Date.now() + intervalMinutes * 60000, jobId: capJobId, ...link,
    });
    return { id: row.id };
  }
  // proposeHostAction — creates a proposal only; execution needs admin approval of the id.
  const command = String(args?.command || '').trim();
  const reason = String(args?.reason || '').trim();
  if (!command || command.length > 20000) throw Object.assign(Error('Command required (max 20000)'), { statusCode: 400 });
  if (!reason) throw Object.assign(Error('Reason required'), { statusCode: 400 });
  const cwd = String(args?.cwd || job.path || '.').slice(0, 2000);
  const timeout = Math.min(Math.max(1, Number(args?.timeout) || 120), 1800);
  return transaction(() => {
    const user = get('users', job.authorId);
    if (!user || user.disabled) throw Object.assign(Error('Job author unavailable'), { statusCode: 403 });
    const action = proposeAction(job.authorId, reason, { kind: 'host', command, cwd, timeout });
    put('adminActions', { id: action.id, jobId: job.id });
    event(job.id, 'action_proposed', { actionId: action.id, command, reason });
    return { id: action.id };
  });
}

function cliOp(op: string, args: any): unknown {
  if (!CLI_OPS.has(op)) throw Object.assign(Error(`Unknown CLI op: ${op}`), { statusCode: 400 });
  if (op === 'ping') return { ok: true };
  if (op === 'listUsers') return all('users').map(({ id, name, role }) => ({ id, name, role }));
  if (op === 'revokeDevice') {
    const deviceId = String(args?.deviceId || '');
    if (!deviceId) throw Object.assign(Error('deviceId required'), { statusCode: 400 });
    del('devices', deviceId);
    return { ok: true };
  }
  if (op === 'recover') {
    const owner = all('users').find((u) => u.role === 'owner' && !u.disabled);
    if (!owner) throw Object.assign(Error('No owner account'), { statusCode: 400 });
    return issueInvite(owner.id, 'owner', []);
  }
  const userId = args?.userId ? String(args.userId) : undefined;
  const user = userId ? all('users').find((u) => u.id === userId || u.name === userId) : undefined;
  if (userId && !user) throw Object.assign(Error('User not found'), { statusCode: 400 });
  return issueInvite(user?.id, 'viewer', []);
}

/** Reads the CLI file token, creating it (mode 0600) on first use. */
export function ensureCliToken(dataDir: string): string {
  const path = join(dataDir, CLI_TOKEN_FILE);
  let token = '';
  try { token = readFileSync(path, 'utf8').trim(); } catch {}
  if (!token || token.length < 32) {
    token = randomBytes(32).toString('hex');
    writeFileSync(path, token + '\n', { mode: 0o600 });
  }
  return token;
}

function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => finish(false), 2000);
    (timer as any).unref?.();
    let probe: ReturnType<typeof connect>;
    try { probe = connect(socketPath); } catch { clearTimeout(timer); finish(false); return; }
    probe.on('connect', () => { clearTimeout(timer); probe.destroy(); finish(true); });
    probe.on('error', () => { clearTimeout(timer); finish(false); });
  });
}

export async function startOwnerIpc(socketPath: string, cliToken: string): Promise<{ stop(): Promise<void> }> {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  try { chmodSync(dirname(socketPath), 0o700); } catch {}
  const server: Server = createServer((sock: Socket) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length > MAX_IPC_LINE + 1024) {
        sock.write(JSON.stringify({ id: null, ok: false, error: 'Request too large', status: 413 }) + '\n');
        sock.destroy();
        return;
      }
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch {
          sock.write(JSON.stringify({ id: null, ok: false, error: 'Bad request', status: 400 }) + '\n');
          continue;
        }
        const id = msg?.id ?? null;
        try {
          const auth = msg?.auth;
          const op = String(msg?.op || '');
          if (!auth || typeof auth !== 'object') throw Object.assign(Error('Missing auth'), { statusCode: 401 });
          if (auth.kind === 'job') {
            const cap = verifyJobCapability(auth.jobId, auth.token);
            if (!cap || cap.jobId !== auth.jobId) {
              throw Object.assign(Error('Stale or cross-job request rejected'), { statusCode: 403 });
            }
            const result = jobOp(cap, op, msg?.args);
            sock.write(JSON.stringify({ id, ok: true, result }) + '\n');
          } else if (auth.kind === 'cli') {
            if (typeof auth.token !== 'string' || !safeEqual(auth.token, cliToken)) {
              throw Object.assign(Error('Unauthorized'), { statusCode: 401 });
            }
            const result = cliOp(op, msg?.args);
            sock.write(JSON.stringify({ id, ok: true, result }) + '\n');
          } else {
            throw Object.assign(Error('Unknown auth kind'), { statusCode: 401 });
          }
        } catch (e: any) {
          const status = Number(e?.statusCode) || 500;
          sock.write(JSON.stringify({ id, ok: false, error: String(e?.message || 'Owner request failed'), status }) + '\n');
        }
      }
    });
  });
  // A socket file left by a crashed owner is not a live owner: unlink it so a
  // listener can bind. A live owner keeps its socket connected, so it is kept.
  if (existsSync(socketPath) && !(await socketIsLive(socketPath))) {
    try { unlinkSync(socketPath); } catch {}
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (err: unknown) => reject(err);
    server.once('error', onError);
    server.listen(socketPath, () => { server.off('error', onError); resolve(); });
  });
  // The IPC server must never hold the event loop open on its own: test and script
  // processes that lazily start an owner for runJob still exit when their work (and
  // any connected workers) is done. The production server stays alive via HTTP.
  server.unref();
  try { chmodSync(socketPath, 0o600); } catch {}
  void revokeJobCapability;
  return {
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

import { type ChildProcess } from 'node:child_process';
import { ownerSocketPath } from '../owner-client.js';
import { ensureCliToken, startOwnerIpc } from '../owner-ipc.js';
import { get, dataDir } from '../store.js';
// The owner process serves job-worker mutations over IPC. The server starts it
// in index.ts; standalone runJob callers (tests, scripts) lazily start it here
// so forked read-only workers always have a live owner to talk to. If another
// owner already serves this directory, its socket is used as-is.
let localOwnerIpcDir: string | undefined;
export async function ensureOwnerIpc(): Promise<void> {
  if (localOwnerIpcDir === dataDir) return;
  try {
    const handle = await startOwnerIpc(ownerSocketPath(dataDir), ensureCliToken(dataDir));
    void handle;
  } catch {
    // Another owner (the running server) already serves this directory.
  }
  localOwnerIpcDir = dataDir;
}
export const active=new Map<string,ChildProcess|null>();
export const runs=new Map<string,Promise<void>>();
export const jobStopped=(id:string)=>['cancelled','interrupted'].includes(get('jobs',id)?.status);

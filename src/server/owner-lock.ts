import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Lifetime-exclusive owner lock for a data directory.
 *
 * The lock is an EXCLUSIVE SQLite transaction held for the lifetime of the
 * owner process on a dedicated lock database. SQLite implements it with POSIX
 * advisory byte-range locks (fcntl), so the kernel releases it when the process
 * exits for any reason (including SIGKILL); no PID file can go stale and be
 * mistaken for a live owner, and PID reuse is irrelevant. A second owner fails
 * closed with SQLITE_BUSY. The pid file below is informational only.
 *
 * Supported: local POSIX filesystems with working fcntl locks (ext4, xfs, btrfs,
 * apfs, tmpfs). Network filesystems with unreliable advisory locking (some NFS
 * setups) are unsupported. Direct SQLite writers that do not take this lock
 * (sqlite3 shell, old binaries, custom scripts) are outside the threat model;
 * they are not OS-enforced out other than by the data directory's 0700 mode.
 */
export interface OwnerLock {
  readonly path: string;
  release(): void;
}

export const OWNER_LOCK_FILE = 'owner.lock';
export const OWNER_INFO_FILE = 'owner.json';

function isBusy(err: unknown): boolean {
  const code = (err as { errcode?: number }).errcode;
  return typeof code === 'number' && (code & 0xff) === 5;
}

/** Returns the held lock or null when another live process owns the directory. */
export function tryAcquireOwnerLock(dataDir: string, role = 'server'): OwnerLock | null {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, OWNER_LOCK_FILE);
  const lockDb = new DatabaseSync(path);
  try {
    lockDb.exec('PRAGMA busy_timeout=0');
    lockDb.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    try { lockDb.close(); } catch {}
    if (isBusy(err)) return null;
    throw err;
  }
  const info = join(dataDir, OWNER_INFO_FILE);
  try { writeFileSync(info, JSON.stringify({ pid: process.pid, role, started: new Date().toISOString() }), { mode: 0o600 }); } catch {}
  let released = false;
  return {
    path,
    release() {
      if (released) return;
      released = true;
      try { lockDb.exec('ROLLBACK'); } catch {}
      try { lockDb.close(); } catch {}
      try { if (JSON.parse(readFileSync(info, 'utf8')).pid === process.pid) unlinkSync(info); } catch {}
    }
  };
}

export function describeOwner(dataDir: string): string {
  try {
    const o = JSON.parse(readFileSync(join(dataDir, OWNER_INFO_FILE), 'utf8'));
    return `pid ${o.pid} (${o.role}) since ${o.started}`;
  } catch { return 'another process'; }
}

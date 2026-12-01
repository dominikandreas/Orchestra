import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TempRoot {
  root: string;
  dataDir: string;
}

/**
 * Create an isolated temporary root directory and point RELAY_DATA_DIR / ORCHESTRA_DATA_DIR
 * at it before any server store module is dynamically imported.
 */
export async function createTempRoot(
  prefix: string,
  options: { dataSubdir?: string } = {}
): Promise<TempRoot> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dataSubdir = options.dataSubdir ?? 'data';
  const dataDir = dataSubdir ? join(root, dataSubdir) : root;
  process.env.RELAY_DATA_DIR = dataDir;
  process.env.ORCHESTRA_DATA_DIR = dataDir;
  return { root, dataDir };
}

/**
 * Safely close an optional SQLite handle and recursively remove the temporary root directory.
 */
export async function cleanupTempRoot(
  root: string | null | undefined,
  db?: { close: () => void } | null
): Promise<void> {
  try {
    db?.close();
  } catch {}
  if (root) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

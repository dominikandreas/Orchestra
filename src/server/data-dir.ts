import { resolve } from 'node:path';

// Single source of truth for the data directory so the owner lock, the store,
// the IPC socket and the CLI always agree on the same location.
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.ORCHESTRA_DATA_DIR || env.RELAY_DATA_DIR || '.data');
}

// Side-effect import for maintenance scripts that write the store directly.
// They may only run while no server owns the data directory.
import { resolveDataDir } from './data-dir.js';
import { tryAcquireOwnerLock, describeOwner } from './owner-lock.js';

const dir = resolveDataDir();
if (!tryAcquireOwnerLock(dir, 'script')) {
  console.error(`Orchestra is running (${describeOwner(dir)}); stop it before running this script, or use the CLI.`);
  process.exit(1);
}

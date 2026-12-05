// MUST be the first import of the server entry point: ES modules evaluate their
// imports in order, so this runs before store.ts opens or migrates the database.
import { resolveDataDir } from './data-dir.js';
import { tryAcquireOwnerLock, describeOwner, type OwnerLock } from './owner-lock.js';

const dir = resolveDataDir();
const lock = tryAcquireOwnerLock(dir, 'server');
if (!lock) {
  console.error(`Orchestra: data directory ${dir} is owned by ${describeOwner(dir)}. Refusing to start a second server (fail closed).`);
  process.exit(1);
}
export const ownerLock: OwnerLock = lock;

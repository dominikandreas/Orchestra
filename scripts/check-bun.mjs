import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_BUN_VERSION = '1.4.5';
const MIN_PARTS = MIN_BUN_VERSION.split('.').map(Number);

export function parseBunVersion(raw) {
  const match = String(raw || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isSupportedBunVersion(version = process.versions?.bun) {
  const parts = parseBunVersion(version);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    if (parts[i] > MIN_PARTS[i]) return true;
    if (parts[i] < MIN_PARTS[i]) return false;
  }
  return true;
}

export function assertBunVersion() {
  const version = process.versions?.bun;
  if (!isSupportedBunVersion(version)) {
    const found = version ? `Bun ${version}` : `non-Bun runtime (${process.execPath})`;
    console.error(
      `Orchestra requires Bun >= ${MIN_BUN_VERSION} (found ${found} at ${process.execPath}). ` +
      `Earlier Bun versions (such as 1.3.9) have unstable node:sqlite support; ensure ~/.bun/bin/bun (>= ${MIN_BUN_VERSION}) is first on PATH.`
    );
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertBunVersion();
}

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

export const FINGERPRINT_VERSION = 3;

export function usesBun(dir) {
  return existsSync(join(dir, 'bun.lock'));
}

function fingerprintEntries(dir, includePublic) {
  const lockfiles = usesBun(dir)
    ? ['bun.lock']
    : ['package-lock.json', join('node_modules', '.package-lock.json')];
  const roots = includePublic
    ? ['src', 'public', 'scripts', 'dist', 'package.json', ...lockfiles]
    : ['src', 'scripts', 'dist', 'package.json', ...lockfiles];
  return roots;
}

export function releaseFingerprintSync(dir, options = {}) {
  const includePublic = options.includePublic !== false;
  const hash = createHash('sha256');
  const walk = (relative) => {
    const full = join(dir, relative);
    const stat = lstatSync(full);
    hash.update(relative + '\0');
    if (stat.isSymbolicLink()) {
      hash.update('link:' + readlinkSync(full));
    } else if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) {
        walk(join(relative, name));
      }
    } else {
      hash.update(readFileSync(full));
    }
  };
  for (const name of fingerprintEntries(dir, includePublic)) {
    if (existsSync(join(dir, name))) walk(name);
  }
  return hash.digest('hex');
}

export async function releaseFingerprint(dir, options = {}) {
  const includePublic = options.includePublic !== false;
  const hash = createHash('sha256');
  const walk = async (relative) => {
    const full = join(dir, relative);
    const stat = await lstat(full);
    hash.update(relative + '\0');
    if (stat.isSymbolicLink()) {
      hash.update('link:' + (await readlink(full)));
    } else if (stat.isDirectory()) {
      for (const name of (await readdir(full)).sort()) {
        await walk(join(relative, name));
      }
    } else {
      hash.update(await readFile(full));
    }
  };
  for (const name of fingerprintEntries(dir, includePublic)) {
    if (existsSync(join(dir, name))) await walk(name);
  }
  return hash.digest('hex');
}

function normalizeReleaseMetadata(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const sha = typeof parsed.sha === 'string' && /^[0-9a-f]{40}$/i.test(parsed.sha) ? parsed.sha.toLowerCase() : undefined;
  if (!sha) return undefined;
  return {
    version: typeof parsed.version === 'string' ? parsed.version : undefined,
    tag: typeof parsed.tag === 'string' ? parsed.tag : undefined,
    sha,
    builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : undefined,
    repo: typeof parsed.repo === 'string' ? parsed.repo : undefined,
    minBunVersion: typeof parsed.minBunVersion === 'string' ? parsed.minBunVersion : undefined
  };
}

export function readReleaseMetadataSync(dir) {
  const metaPath = join(dir, 'release-metadata.json');
  if (!existsSync(metaPath)) return undefined;
  try {
    return normalizeReleaseMetadata(JSON.parse(readFileSync(metaPath, 'utf8')));
  } catch {
    return undefined;
  }
}

export async function readReleaseMetadata(dir) {
  const metaPath = join(dir, 'release-metadata.json');
  if (!existsSync(metaPath)) return undefined;
  try {
    return normalizeReleaseMetadata(JSON.parse(await readFile(metaPath, 'utf8')));
  } catch {
    return undefined;
  }
}

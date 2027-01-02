import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_BUN_VERSION } from '../check-bun.mjs';
import { validateTag } from './next-tag.mjs';

export const REQUIRED_RELEASE_ENTRIES = [
  'src',
  'dist',
  'public',
  'scripts',
  'package.json',
  'bun.lock',
  'README.md',
  'docs'
];

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(await readFile(filePath));
  return hash.digest('hex');
}

export async function buildRelease({
  rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url))),
  outDir = join(rootDir, 'release-artifacts'),
  tag,
  version,
  sha,
  repo = 'dominikandreas/Orchestra',
  minBunVersion = MIN_BUN_VERSION,
  builtAt = new Date().toISOString()
}) {
  const validTag = validateTag(tag);
  const resolvedVersion = version || validTag.slice(1);
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`Invalid commit SHA "${sha}". Expected a 40-character hex string.`);
  }
  const normalizedSha = sha.toLowerCase();
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error(`Invalid repository "${repo}". Expected owner/name.`);
  }

  const root = resolve(rootDir);
  const out = resolve(outDir);
  await mkdir(out, { recursive: true });

  const staging = await mkdtemp(join(tmpdir(), 'orchestra-release-stage-'));
  try {
    const entriesToCopy = [...REQUIRED_RELEASE_ENTRIES];
    const rootEntries = await readdir(root);
    for (const entry of rootEntries.sort()) {
      if (/^tsconfig.*\.json$/.test(entry)) {
        entriesToCopy.push(entry);
      }
    }

    for (const rel of entriesToCopy) {
      const srcPath = join(root, rel);
      if (!existsSync(srcPath)) {
        throw new Error(`Missing required release path: ${rel}`);
      }
      await cp(srcPath, join(staging, rel), { recursive: true });
    }

    const metadata = {
      version: resolvedVersion,
      tag: validTag,
      sha: normalizedSha,
      builtAt,
      repo,
      minBunVersion
    };
    await writeFile(join(staging, 'release-metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

    const assetName = `orchestra-${validTag}.tar.gz`;
    const tarballPath = join(out, assetName);
    const stageEntries = (await readdir(staging)).sort();

    try {
      execFileSync('tar', ['--owner=0', '--group=0', '--sort=name', '-czf', tarballPath, '-C', staging, ...stageEntries], {
        stdio: 'pipe'
      });
    } catch {
      execFileSync('tar', ['-czf', tarballPath, '-C', staging, ...stageEntries], {
        stdio: 'pipe'
      });
    }

    const assetSha256 = await sha256File(tarballPath);
    const sumsPath = join(out, 'SHA256SUMS');
    await writeFile(sumsPath, `${assetSha256}  ${assetName}\n`, 'utf8');

    const manifest = {
      tag: validTag,
      version: resolvedVersion,
      sha: normalizedSha,
      publishedAt: builtAt,
      assetName,
      assetSha256,
      minBunVersion
    };
    const manifestPath = join(out, 'release-manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    return {
      assetName,
      assetSha256,
      tarballPath,
      sumsPath,
      manifestPath,
      metadata,
      manifest
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function runCli() {
  const args = process.argv.slice(2);
  let rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  let outDir = join(rootDir, 'release-artifacts');
  let tag = '';
  let sha = process.env.GITHUB_SHA || '';
  let repo = process.env.GITHUB_REPOSITORY || 'dominikandreas/Orchestra';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root' && args[i + 1]) rootDir = resolve(args[++i]);
    else if (arg === '--out-dir' && args[i + 1]) outDir = resolve(args[++i]);
    else if (arg === '--tag' && args[i + 1]) tag = args[++i];
    else if (arg === '--sha' && args[i + 1]) sha = args[++i];
    else if (arg === '--repo' && args[i + 1]) repo = args[++i];
  }

  const result = await buildRelease({ rootDir, outDir, tag, sha, repo });
  console.log(JSON.stringify({
    assetName: result.assetName,
    assetSha256: result.assetSha256,
    tarballPath: result.tarballPath,
    sumsPath: result.sumsPath,
    manifestPath: result.manifestPath
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

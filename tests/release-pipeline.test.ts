import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { computeNextTag, getCalVerPrefix, validateTag } from '../scripts/release/next-tag.mjs';
import { buildRelease, sha256File } from '../scripts/release/build-release.mjs';

const { root } = await createTempRoot('orchestra-release-pipeline-');

afterAll(async () => {
  await cleanupTempRoot(root);
});

test('GitHub Actions release workflow defines required triggers, concurrency, checks, and release assets', async () => {
  const yml = await readFile(join(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(yml, /push:\s*\n\s*branches:\s*\n\s*-\s*main/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /tag:/);
  assert.match(yml, /permissions:\s*\n\s*contents:\s*write/);
  assert.match(yml, /concurrency:\s*\n\s*group:\s*release\s*\n\s*cancel-in-progress:\s*false/);
  assert.match(yml, /runs-on:\s*ubuntu-latest/);
  assert.match(yml, /oven-sh\/setup-bun/);
  assert.match(yml, /bun-version:\s*['"]?1\.4\.5['"]?/);
  assert.match(yml, /bun install --frozen-lockfile/);
  assert.match(yml, /bun run lint/);
  assert.match(yml, /bun run test/);
  assert.match(yml, /bun run build/);
  assert.match(yml, /scripts\/release\/next-tag\.mjs/);
  assert.match(yml, /scripts\/release\/build-release\.mjs/);
  assert.match(yml, /gh release create/);
  assert.match(yml, /--generate-notes/);
  assert.match(yml, /orchestra-.*\.tar\.gz/);
  assert.match(yml, /SHA256SUMS/);
  assert.match(yml, /release-manifest\.json/);
  assert.match(yml, /--prerelease/);
});

test('next-tag computes UTC CalVer increments cleanly and ignores unrelated tags', () => {
  const jan2027 = new Date('2027-01-15T12:00:00Z');
  const feb2027 = new Date('2027-02-01T00:00:00Z');

  assert.deepEqual(getCalVerPrefix(jan2027), { year: 2027, month: 1 });
  assert.deepEqual(getCalVerPrefix(feb2027), { year: 2027, month: 2 });

  // First release in a month
  assert.deepEqual(computeNextTag({ tags: [], date: jan2027 }), {
    tag: 'v2027.1.1',
    version: '2027.1.1'
  });

  // Numeric increment past 9 -> 10, ignoring legacy, unrelated, prerelease, and other months/years
  assert.deepEqual(
    computeNextTag({
      tags: [
        'v0.1.1',
        'v0.1.10',
        'v2026.12.9',
        'v2027.1.1',
        'v2027.1.2',
        'v2027.1.9',
        'v2027.1.15-rc.1',
        'v2027.2.5',
        'nightly-build'
      ],
      date: jan2027,
      packageVersion: '0.1.0'
    }),
    { tag: 'v2027.1.10', version: '2027.1.10' }
  );

  // Continues incrementing numerically past 10 -> 11
  assert.deepEqual(
    computeNextTag({
      tags: ['v2027.1.9', 'v2027.1.10'],
      date: jan2027
    }),
    { tag: 'v2027.1.11', version: '2027.1.11' }
  );

  // Month rollover resets counter back to 1
  assert.deepEqual(
    computeNextTag({
      tags: ['v2027.1.10'],
      date: feb2027
    }),
    { tag: 'v2027.2.1', version: '2027.2.1' }
  );

  // Custom tag override
  assert.deepEqual(
    computeNextTag({
      tags: ['v2027.1.10'],
      date: jan2027,
      customTag: 'v2027.1.5-rc.1'
    }),
    { tag: 'v2027.1.5-rc.1', version: '2027.1.5-rc.1' }
  );

  assert.throws(() => validateTag('2027.1.1'), /Invalid release tag/);
  assert.throws(() => validateTag('v2027.1.1; rm -rf /'), /Invalid release tag/);
});

test('build-release packages expected files, metadata, SHA256SUMS, and release-manifest.json', async () => {
  const fixtureRoot = join(root, 'repo');
  const outDir = join(root, 'out');
  for (const dir of ['src', 'dist', 'public', 'scripts', 'docs']) {
    await mkdir(join(fixtureRoot, dir), { recursive: true });
  }
  await writeFile(join(fixtureRoot, 'src', 'index.ts'), 'export const ok = true;\n');
  await writeFile(join(fixtureRoot, 'dist', 'index.html'), '<html>ok</html>\n');
  await writeFile(join(fixtureRoot, 'public', 'icon.svg'), '<svg/>\n');
  await writeFile(join(fixtureRoot, 'scripts', 'launch.mjs'), '// launch\n');
  await writeFile(join(fixtureRoot, 'docs', 'guide.md'), '# Guide\n');
  await writeFile(join(fixtureRoot, 'package.json'), '{"name":"orchestra","version":"0.1.0"}\n');
  await writeFile(join(fixtureRoot, 'bun.lock'), '{"lockfileVersion":1}\n');
  await writeFile(join(fixtureRoot, 'README.md'), '# Orchestra\n');
  await writeFile(join(fixtureRoot, 'tsconfig.json'), '{}\n');
  await writeFile(join(fixtureRoot, 'tsconfig.base.json'), '{}\n');
  await writeFile(join(fixtureRoot, '.env'), 'SECRET=should-not-be-packaged\n');

  const sha = 'a'.repeat(40);
  const res = await buildRelease({
    rootDir: fixtureRoot,
    outDir,
    tag: 'v0.1.3',
    sha,
    repo: 'dominikandreas/Orchestra',
    builtAt: '2026-01-02T00:00:00.000Z'
  });

  assert.equal(res.assetName, 'orchestra-v0.1.3.tar.gz');
  assert.ok(existsSync(res.tarballPath));
  assert.ok(existsSync(res.sumsPath));
  assert.ok(existsSync(res.manifestPath));

  const actualSha256 = await sha256File(res.tarballPath);
  assert.equal(res.assetSha256, actualSha256);

  const sumsText = await readFile(res.sumsPath, 'utf8');
  assert.equal(sumsText.trim(), `${actualSha256}  orchestra-v0.1.3.tar.gz`);

  const manifest = JSON.parse(await readFile(res.manifestPath, 'utf8'));
  assert.deepEqual(manifest, {
    tag: 'v0.1.3',
    version: '0.1.3',
    sha,
    publishedAt: '2026-01-02T00:00:00.000Z',
    assetName: 'orchestra-v0.1.3.tar.gz',
    assetSha256: actualSha256,
    minBunVersion: '1.4.5'
  });

  const entries = execFileSync('tar', ['-tzf', res.tarballPath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(entries.some((e) => e === 'release-metadata.json' || e === './release-metadata.json'));
  assert.ok(entries.some((e) => e.includes('src/index.ts')));
  assert.ok(entries.some((e) => e.includes('dist/index.html')));
  assert.ok(entries.some((e) => e.includes('public/icon.svg')));
  assert.ok(entries.some((e) => e.includes('tsconfig.json')));
  assert.ok(entries.some((e) => e.includes('tsconfig.base.json')));
  assert.ok(!entries.some((e) => e.includes('.env')), 'Must not package untracked .env file');
});

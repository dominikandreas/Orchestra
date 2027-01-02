import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { buildRelease } from '../scripts/release/build-release.mjs';
import { releaseFingerprintSync } from '../scripts/release/fingerprint.mjs';
import type { UpdateDeps } from '../src/server/updates.js';

const { root } = await createTempRoot('orchestra-updates-');
const s = await import('../src/server/store.js');
const self = await import('../src/server/self.js');
const updates = await import('../src/server/updates.js');
const { createApp } = await import('../src/server/app.js');

afterAll(async () => {
  await cleanupTempRoot(root, s.db);
});

async function makeDeviceAuth(role: 'owner' | 'member' | 'viewer') {
  const user = s.put('users', { name: `User-${role}`, role });
  const rawToken = s.token();
  s.put('devices', { userId: user.id, name: `${role}-dev`, hash: s.hash(rawToken) });
  return { user, headers: { authorization: `Bearer ${rawToken}` } };
}

async function linkNodeModulesWithLock(targetDir: string, lockContent: string) {
  await writeFile(join(targetDir, 'bun.lock'), lockContent);
  const nm = join(targetDir, 'node_modules');
  await mkdir(nm, { recursive: true });
  const hostNm = join(process.cwd(), 'node_modules');
  if (existsSync(hostNm)) {
    for (const entry of await readdir(hostNm)) {
      await symlink(join(hostNm, entry), join(nm, entry));
    }
  }
}

function runLaunch(launchRoot: string, dataDir: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [join(launchRoot, 'scripts', 'launch.mjs')], {
      cwd: launchRoot,
      env: { ...process.env, RELAY_DATA_DIR: dataDir, ORCHESTRA_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout?.on('data', (b) => { output += b.toString(); });
    child.stderr?.on('data', (b) => { output += b.toString(); });
    child.on('close', (code, signal) => resolve({ code, signal, output }));
  });
}

test('compareSemver and evaluateUpdateAvailability handle tarball, git, and unknown installs', () => {
  assert.equal(updates.compareSemver('v0.1.2', '0.1.1'), 1);
  assert.equal(updates.compareSemver('v0.1.2', 'v0.1.2'), 0);
  assert.equal(updates.compareSemver('0.1.1', '0.1.2'), -1);
  assert.equal(updates.compareSemver('invalid', '0.1.2'), null);

  const latest = {
    tag: 'v0.1.5',
    version: '0.1.5',
    name: 'Orchestra v0.1.5',
    sha: 'a'.repeat(40),
    htmlUrl: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.5',
    body: 'notes'
  };

  // Same SHA -> up to date
  assert.equal(
    updates.evaluateUpdateAvailability({ version: '0.1.5', sha: 'a'.repeat(40), installType: 'tarball' }, latest).status,
    'up-to-date'
  );

  // Tarball with different SHA -> behind
  const tarballBehind = updates.evaluateUpdateAvailability(
    { version: '0.1.4', tag: 'v0.1.4', sha: 'b'.repeat(40), installType: 'tarball' },
    latest
  );
  assert.equal(tarballBehind.status, 'behind');
  assert.equal(tarballBehind.updateAvailable, true);

  // Git dev checkout with different SHA and >= version -> diverged (not flagged behind)
  const gitDev = updates.evaluateUpdateAvailability(
    { version: '0.1.5', sha: 'c'.repeat(40), installType: 'git' },
    latest
  );
  assert.equal(gitDev.status, 'diverged');
  assert.equal(gitDev.updateAvailable, false);

  // Git checkout with older version and different SHA -> behind
  const gitOlder = updates.evaluateUpdateAvailability(
    { version: '0.1.0', sha: 'c'.repeat(40), installType: 'git' },
    latest
  );
  assert.equal(gitOlder.status, 'behind');
  assert.equal(gitOlder.updateAvailable, true);

  // Unknown SHA falls back to SemVer
  const unknownSha = updates.evaluateUpdateAvailability(
    { version: '0.1.2', installType: 'unknown' },
    latest
  );
  assert.equal(unknownSha.status, 'behind');
  assert.equal(unknownSha.updateAvailable, true);
});

test('checkForUpdates handles 200, 304 ETag caching, and 403/429 rate-limit backoff', async () => {
  const owner = s.put('users', { role: 'owner' });
  updates.saveUpdateSettings({ repo: 'dominikandreas/Orchestra', enabled: true }, owner.id);
  assert.throws(() => updates.validateRepoName('bad repo/name!'), /owner\/name/);

  const sha = '1'.repeat(40);
  const requests: Array<{ url: string; headers: Headers }> = [];
  let mode: 'ok' | '304' | '429' = 'ok';
  let clock = Date.parse('2026-06-01T12:00:00.000Z');

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ url, headers });
    if (url.endsWith('/releases/latest')) {
      if (mode === '304') {
        return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
      }
      if (mode === '429') {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '120' }
        });
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v0.1.9',
          name: 'Orchestra v0.1.9',
          body: 'Bug fixes',
          html_url: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.9',
          published_at: '2026-06-01T10:00:00.000Z',
          target_commitish: 'main',
          assets: [
            {
              name: 'orchestra-v0.1.9.tar.gz',
              browser_download_url: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/orchestra-v0.1.9.tar.gz'
            },
            {
              name: 'SHA256SUMS',
              browser_download_url: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/SHA256SUMS'
            },
            {
              name: 'release-manifest.json',
              browser_download_url: 'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.9/release-manifest.json'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-1"' } }
      );
    }
    if (url.endsWith('/release-manifest.json')) {
      return new Response(
        JSON.stringify({
          tag: 'v0.1.9',
          version: '0.1.9',
          sha,
          publishedAt: '2026-06-01T10:00:00.000Z',
          assetName: 'orchestra-v0.1.9.tar.gz',
          assetSha256: 'e'.repeat(64),
          minBunVersion: '1.4.5'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof globalThis.fetch;

  const res1 = await updates.checkForUpdates({ force: true }, { fetch: fakeFetch, now: () => clock });
  assert.equal(res1.latest?.tag, 'v0.1.9');
  assert.equal(res1.latest?.sha, sha);
  assert.equal(res1.error, undefined);

  // 304 keeps cached release and sends If-None-Match
  mode = '304';
  clock += 60_000;
  const res2 = await updates.checkForUpdates({ force: true }, { fetch: fakeFetch, now: () => clock });
  assert.equal(res2.latest?.tag, 'v0.1.9');
  assert.equal(requests[requests.length - 1].headers.get('if-none-match'), '"etag-1"');

  // 429 sets rateLimitResetAt without throwing, and subsequent non-forced call skips network
  mode = '429';
  clock += 60_000;
  const res3 = await updates.checkForUpdates({ force: true }, { fetch: fakeFetch, now: () => clock });
  assert.match(res3.error || '', /rate limit/i);
  assert.ok(res3.rateLimitResetAt);
  const countBeforeBackoff = requests.length;
  await updates.checkForUpdates({ force: false }, { fetch: fakeFetch, now: () => clock + 10_000 });
  assert.equal(requests.length, countBeforeBackoff, 'Should skip network during rate-limit backoff');
});

test('URL validation and safeFetchWithRedirects block SSRF and never leak token to asset hosts', async () => {
  assert.throws(() => updates.validateDownloadUrl('http://github.com/a/b'), /HTTPS/);
  assert.throws(() => updates.validateDownloadUrl('https://evil.example.com/a.tar.gz'), /not in the allowed/);
  assert.throws(() => updates.validateDownloadUrl('https://user:pass@github.com/a/b'), /credentials/);
  assert.ok(updates.validateDownloadUrl('https://objects.githubusercontent.com/release/asset.tar.gz'));

  // Redirect to disallowed host is rejected
  const evilRedirectFetch = (async () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example.com/pwn.tar.gz' } })
  ) as unknown as typeof globalThis.fetch;

  await assert.rejects(
    () => updates.safeFetchWithRedirects('https://github.com/dominikandreas/Orchestra/releases/download/v0.1.1/a.tar.gz', {
      fetchImpl: evilRedirectFetch,
      token: 'ghp_super_secret_token_12345'
    }),
    /not in the allowed/
  );

  // Redirect to objects.githubusercontent.com strips Authorization header
  const seenAuth: Record<string, string | null> = {};
  const assetRedirectFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    seenAuth[new URL(url).hostname] = h.get('authorization');
    if (url.startsWith('https://github.com/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://objects.githubusercontent.com/assets/orchestra.tar.gz' }
      });
    }
    return new Response('ok', { status: 200 });
  }) as unknown as typeof globalThis.fetch;

  const okRes = await updates.safeFetchWithRedirects(
    'https://github.com/dominikandreas/Orchestra/releases/download/v0.1.1/a.tar.gz',
    { fetchImpl: assetRedirectFetch, token: 'ghp_super_secret_token_12345' }
  );
  assert.equal(okRes.status, 200);
  assert.equal(seenAuth['github.com'], 'Bearer ghp_super_secret_token_12345');
  assert.equal(seenAuth['objects.githubusercontent.com'], null);
});

test('validateTarListing and safeExtractTarball reject tar-slip, absolute paths, and escaping symlinks', async () => {
  const dest = join(root, 'extract-dest');
  assert.throws(
    () => updates.validateTarListing('-rw-r--r-- 0/0 10 2026-01-01 00:00 ../escape.txt\n', dest),
    /path traversal/
  );
  assert.throws(
    () => updates.validateTarListing('-rw-r--r-- 0/0 10 2026-01-01 00:00 /etc/passwd\n', dest),
    /unsafe path/
  );
  assert.throws(
    () => updates.validateTarListing('lrwxrwxrwx 0/0 0 2026-01-01 00:00 sub/link -> ../../outside\n', dest),
    /escapes destination/
  );
  assert.throws(
    () => updates.validateTarListing('hrw-r--r-- 0/0 0 2026-01-01 00:00 a link to b\n', dest),
    /unsupported entry type/
  );

  // Real crafted tarball with escaping symlink
  const badSrc = join(root, 'bad-tar-src');
  const badTar = join(root, 'bad.tar.gz');
  await mkdir(join(badSrc, 'sub'), { recursive: true });
  await symlink('../../etc/passwd', join(badSrc, 'sub', 'evil-link'));
  execFileSync('tar', ['-czf', badTar, '-C', badSrc, 'sub']);

  const badTarget = join(root, 'releases', 'bad-release');
  await assert.rejects(() => updates.safeExtractTarball(badTar, badTarget), /escapes destination/);
  assert.equal(existsSync(badTarget), false);
});

test('prepareUpdate verifies checksums, stages ready github-release, and activateDeployment accepts it', async () => {
  const owner = s.put('users', { role: 'owner' });
  const fixtureRoot = join(root, 'prep-repo');
  const outDir = join(root, 'prep-out');
  for (const dir of ['src/server', 'dist', 'public', 'scripts/release', 'docs']) {
    await mkdir(join(fixtureRoot, dir), { recursive: true });
  }
  await writeFile(join(fixtureRoot, 'src/server/index.ts'), 'export const ok = true;\n');
  await writeFile(join(fixtureRoot, 'dist/index.html'), '<html>ok</html>\n');
  await writeFile(join(fixtureRoot, 'public/logo.svg'), '<svg/>\n');
  await writeFile(join(fixtureRoot, 'scripts/launch.mjs'), '// launch\n');
  await writeFile(join(fixtureRoot, 'docs/readme.md'), '# docs\n');
  await writeFile(join(fixtureRoot, 'package.json'), '{"name":"orchestra","version":"0.1.0","type":"module"}\n');
  await writeFile(join(fixtureRoot, 'bun.lock'), '{"lockfileVersion":1}\n');
  await writeFile(join(fixtureRoot, 'README.md'), '# Orchestra\n');
  await writeFile(join(fixtureRoot, 'tsconfig.json'), '{}\n');

  const sha = '2'.repeat(40);
  const built = await buildRelease({
    rootDir: fixtureRoot,
    outDir,
    tag: 'v0.1.12',
    sha,
    repo: 'dominikandreas/Orchestra'
  });

  const tarballBytes = await readFile(built.tarballPath);
  const sumsText = await readFile(built.sumsPath, 'utf8');
  const manifestText = await readFile(built.manifestPath, 'utf8');

  let corruptTarball = true;
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: 'v0.1.12',
          name: 'Orchestra v0.1.12',
          body: 'Release notes for v0.1.12',
          html_url: 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.12',
          published_at: '2026-06-02T00:00:00.000Z',
          target_commitish: sha,
          assets: [
            {
              name: built.assetName,
              browser_download_url: `https://objects.githubusercontent.com/assets/${built.assetName}`
            },
            {
              name: 'SHA256SUMS',
              browser_download_url: 'https://objects.githubusercontent.com/assets/SHA256SUMS'
            },
            {
              name: 'release-manifest.json',
              browser_download_url: 'https://objects.githubusercontent.com/assets/release-manifest.json'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url.endsWith('/SHA256SUMS')) return new Response(sumsText, { status: 200 });
    if (url.endsWith('/release-manifest.json')) return new Response(manifestText, { status: 200 });
    if (url.endsWith(built.assetName)) {
      return new Response(corruptTarball ? Buffer.from('corrupted-tarball-data') : tarballBytes, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof globalThis.fetch;

  const deps: UpdateDeps = {
    fetch: fakeFetch,
    runInstall: async () => ({ exitCode: 0, output: 'installed ok' }),
    runHealthCheck: async () => ({ ok: true, output: '{"ok":true}' })
  };

  // First attempt: checksum mismatch fails and cleans up
  await assert.rejects(() => updates.prepareUpdate(owner.id, { tag: 'v0.1.12' }, deps), /Checksum mismatch/);
  const releasesDir = join(s.dataDir, 'releases');
  if (existsSync(releasesDir)) {
    assert.equal((await readdir(releasesDir)).length, 0, 'Failed prepare must leave nothing in releases/');
  }

  // Second attempt: valid tarball succeeds and can be activated
  corruptTarball = false;
  const prepared = await updates.prepareUpdate(owner.id, { tag: 'v0.1.12' }, deps);
  assert.equal(prepared.source, 'github-release');
  assert.equal(prepared.tag, 'v0.1.12');
  assert.equal(prepared.version, '0.1.12');
  assert.equal(prepared.sha, sha);
  assert.equal(prepared.status, 'ready');
  assert.ok(prepared.artifactDigest);
  assert.equal(prepared.releaseUrl, 'https://github.com/dominikandreas/Orchestra/releases/tag/v0.1.12');
  assert.equal(prepared.releaseNotes, 'Release notes for v0.1.12');

  // Shared fingerprint matches between server and launcher
  assert.equal(prepared.artifactDigest, releaseFingerprintSync(prepared.path, { includePublic: true }));

  // Existing admin-approved activateDeployment accepts the non-git github-release
  const act = await self.activateDeployment(prepared.id, owner.id);
  assert.equal(act.ok, true);
  assert.equal(s.get('releases', prepared.id)?.status, 'active');
});

test('scripts/launch.mjs rolls back to verified tarball release without .git, refuses tampered public/ or SHA, and supports legacy v2', async () => {
  const launchRoot = join(root, 'tarball-launch');
  const launchData = join(launchRoot, '.data');
  const marker = join(launchRoot, 'started.txt');
  await mkdir(join(launchRoot, 'scripts', 'release'), { recursive: true });
  await mkdir(join(launchRoot, 'src', 'server'), { recursive: true });
  await mkdir(launchData, { recursive: true });
  await cp(join(process.cwd(), 'scripts', 'launch.mjs'), join(launchRoot, 'scripts', 'launch.mjs'));
  await cp(join(process.cwd(), 'scripts', 'check-bun.mjs'), join(launchRoot, 'scripts', 'check-bun.mjs'));
  await cp(join(process.cwd(), 'scripts', 'release', 'fingerprint.mjs'), join(launchRoot, 'scripts', 'release', 'fingerprint.mjs'));
  await linkNodeModulesWithLock(launchRoot, '{"lockfileVersion":3,"root":true}\n');
  await writeFile(join(launchRoot, 'src', 'server', 'index.ts'), 'process.exit(0);');

  // Build two tarball releases (no .git directory!)
  const rel1 = join(launchRoot, 'rel-tar-1');
  const rel2 = join(launchRoot, 'rel-tar-2');
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);

  await mkdir(join(rel1, 'src', 'server'), { recursive: true });
  await mkdir(join(rel1, 'public'), { recursive: true });
  await writeFile(join(rel1, 'package.json'), '{"name":"rel1","type":"module"}\n');
  await writeFile(join(rel1, 'public', 'app.txt'), 'original-public-asset\n');
  await writeFile(join(rel1, 'release-metadata.json'), JSON.stringify({ version: '0.1.1', tag: 'v0.1.1', sha: sha1 }));
  await writeFile(
    join(rel1, 'src', 'server', 'index.ts'),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "tarball-rel1-ok");`
  );
  await linkNodeModulesWithLock(rel1, '{"lockfileVersion":3,"rel":1}\n');

  await mkdir(join(rel2, 'src', 'server'), { recursive: true });
  await writeFile(join(rel2, 'package.json'), '{"name":"rel2","type":"module"}\n');
  await writeFile(join(rel2, 'release-metadata.json'), JSON.stringify({ version: '0.1.2', tag: 'v0.1.2', sha: sha2 }));
  await writeFile(join(rel2, 'src', 'server', 'index.ts'), 'process.exit(42);');
  await linkNodeModulesWithLock(rel2, '{"lockfileVersion":3,"rel":2}\n');

  const digest1v3 = await self.releaseFingerprint(rel1);
  const digest2v3 = await self.releaseFingerprint(rel2);
  assert.equal(digest1v3, releaseFingerprintSync(rel1, { includePublic: true }));

  // 1. Valid v3 tarball rollback succeeds
  await writeFile(join(launchData, 'active-release.json'), JSON.stringify({
    path: rel2,
    sha: sha2,
    artifactDigest: digest2v3,
    previous: rel1,
    previousSha: sha1,
    previousDigest: digest1v3,
    fingerprintVersion: 3
  }));
  const okRollback = await runLaunch(launchRoot, launchData);
  assert.equal(okRollback.code, 0, okRollback.output);
  assert.equal(await readFile(marker, 'utf8'), 'tarball-rel1-ok');
  assert.match(okRollback.output, /restoring previous version/);

  // 2. Legacy v2 rollback (digest computed without public/) still works
  await rm(marker, { force: true });
  const digest1v2 = releaseFingerprintSync(rel1, { includePublic: false });
  assert.notEqual(digest1v2, digest1v3, 'v2 and v3 fingerprints must differ when public/ exists');
  await writeFile(join(launchData, 'active-release.json'), JSON.stringify({
    path: rel2,
    sha: sha2,
    artifactDigest: digest2v3,
    previous: rel1,
    previousSha: sha1,
    previousDigest: digest1v2,
    fingerprintVersion: 2
  }));
  const v2Rollback = await runLaunch(launchRoot, launchData);
  assert.equal(v2Rollback.code, 0, v2Rollback.output);
  assert.equal(await readFile(marker, 'utf8'), 'tarball-rel1-ok');

  // 3. Tampering with public/ causes v3 rollback to be refused
  await rm(marker, { force: true });
  await writeFile(join(rel1, 'public', 'app.txt'), 'tampered-public-asset\n');
  await writeFile(join(launchData, 'active-release.json'), JSON.stringify({
    path: rel2,
    sha: sha2,
    artifactDigest: digest2v3,
    previous: rel1,
    previousSha: sha1,
    previousDigest: digest1v3,
    fingerprintVersion: 3
  }));
  const tamperedPubRes = await runLaunch(launchRoot, launchData);
  assert.notEqual(tamperedPubRes.code, 0);
  assert.equal(existsSync(marker), false);

  // Restore public/ and tamper release-metadata.json SHA -> refused
  await writeFile(join(rel1, 'public', 'app.txt'), 'original-public-asset\n');
  await writeFile(join(rel1, 'release-metadata.json'), JSON.stringify({ version: '0.1.1', tag: 'v0.1.1', sha: 'f'.repeat(40) }));
  const tamperedShaRes = await runLaunch(launchRoot, launchData);
  assert.notEqual(tamperedShaRes.code, 0);
  assert.equal(existsSync(marker), false);
});

test('HTTP routes enforce RBAC, mask update tokens, and handle per-tag dismissals; poller is disabled in NODE_ENV=test', async () => {
  // Poller is a no-op under NODE_ENV=test
  let called = false;
  const stop = updates.startUpdateChecker({
    fetch: (async () => { called = true; return new Response('{}'); }) as unknown as typeof globalThis.fetch
  });
  stop();
  assert.equal(called, false);

  const app = await createApp();
  try {
    const adminAuth = await makeDeviceAuth('owner');
    const memberAuth = await makeDeviceAuth('member');

    // Non-admin gets 403 on write/admin endpoints
    for (const [method, url, payload] of [
      ['POST', '/api/updates/check', {}],
      ['POST', '/api/updates/prepare', {}],
      ['PUT', '/api/updates/settings', { enabled: false }],
      ['POST', '/api/updates/dismiss', { tag: 'v0.1.12' }]
    ] as const) {
      const r = await app.inject({ method, url, headers: memberAuth.headers, payload });
      assert.equal(r.statusCode, 403, `${method} ${url} should reject non-admin`);
    }

    // Admin saves secret token -> never returned in responses, and redact() masks it
    const secretToken = 'ghp_TestSecretUpdateToken987654321';
    const saveRes = await app.inject({
      method: 'PUT',
      url: '/api/updates/settings',
      headers: adminAuth.headers,
      payload: { enabled: true, repo: 'dominikandreas/Orchestra', intervalHours: 12, token: secretToken }
    });
    assert.equal(saveRes.statusCode, 200);
    assert.ok(!saveRes.body.includes(secretToken), 'Token must never appear in API response');
    const saveBody = saveRes.json();
    assert.equal(saveBody.settings.hasToken, true);
    assert.equal(saveBody.settings.intervalHours, 12);
    assert.equal(s.redact(`leaked=${secretToken}`), 'leaked=[REDACTED]');

    // Non-admin status is minimal (no settings, repo, token, or error)
    const memberStatus = await app.inject({
      method: 'GET',
      url: '/api/updates/status',
      headers: memberAuth.headers
    });
    assert.equal(memberStatus.statusCode, 200);
    const memberJson = memberStatus.json();
    assert.deepEqual(Object.keys(memberJson).sort(), ['available', 'tag']);

    // Admin dismisses a tag -> dismissed becomes true for that tag
    const dismissRes = await app.inject({
      method: 'POST',
      url: '/api/updates/dismiss',
      headers: adminAuth.headers,
      payload: { tag: 'v0.1.12' }
    });
    assert.equal(dismissRes.statusCode, 200);
    assert.ok(dismissRes.json().dismissedTags.includes('v0.1.12'));

    const adminStatus = await app.inject({
      method: 'GET',
      url: '/api/updates/status',
      headers: adminAuth.headers
    });
    assert.equal(adminStatus.statusCode, 200);
    assert.equal(adminStatus.json().dismissed, true);
  } finally {
    await app.close();
  }
});

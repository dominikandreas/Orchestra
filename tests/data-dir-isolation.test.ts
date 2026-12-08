import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-data-dir-isolation-');
after(async () => {
  await cleanupTempRoot(root, null);
});

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

test('package.json test script and every test file/runner setting RELAY_DATA_DIR also sets ORCHESTRA_DATA_DIR', async () => {
  const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
  const testScript = String(pkg.scripts?.test || '');
  assert.match(testScript, /ORCHESTRA_DATA_DIR=/, 'package.json test script must set ORCHESTRA_DATA_DIR');
  assert.match(testScript, /RELAY_DATA_DIR=/, 'package.json test script must set RELAY_DATA_DIR');

  const files = await walkFiles(resolve('tests'));
  const offenders: string[] = [];

  for (const file of files) {
    const rel = relative(resolve('.'), file);
    if (rel === 'tests/data-dir-isolation.test.ts') continue;
    const text = await readFile(file, 'utf8');
    const lines = text.split('\n');

    // 1. Any file assigning process.env.RELAY_DATA_DIR must also assign process.env.ORCHESTRA_DATA_DIR.
    const setsRelayEnv = /process\.env\.RELAY_DATA_DIR\s*=/.test(text);
    const setsOrchestraEnv = /process\.env\.ORCHESTRA_DATA_DIR\s*=/.test(text);
    if (setsRelayEnv && !setsOrchestraEnv) {
      offenders.push(`${rel}: assigns process.env.RELAY_DATA_DIR without process.env.ORCHESTRA_DATA_DIR`);
    }

    // 2. Every line passing RELAY_DATA_DIR in an object literal / env block must also pass ORCHESTRA_DATA_DIR nearby
    //    (except explicit resolveDataDir fallback unit tests in tests/phase-2-performance.test.ts).
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!/\bRELAY_DATA_DIR\s*:/.test(line)) continue;
      if (rel === 'tests/phase-2-performance.test.ts' && /resolveDataDir\s*\(/.test(line)) continue;
      const window = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join('\n');
      if (!/\bORCHESTRA_DATA_DIR\s*:/.test(window)) {
        offenders.push(`${rel}:${i + 1}: sets RELAY_DATA_DIR in env object without ORCHESTRA_DATA_DIR`);
      }
    }

    // 3. Every *.test.ts importing store.js or app.js must isolate data dir (createTempRoot or both env vars),
    //    and must not statically import store-dependent src/server/* modules before setting data dir isolation.
    if (/^tests\/[^/]+\.test\.ts$/.test(rel)) {
      if (/['"]\.\.\/src\/server\/(store|app)\.js['"]/.test(text)) {
        const usesHelper = /createTempRoot\s*\(/.test(text);
        if (!usesHelper && !(setsRelayEnv && setsOrchestraEnv)) {
          offenders.push(`${rel}: imports store/app without createTempRoot or ORCHESTRA_DATA_DIR+RELAY_DATA_DIR`);
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*import\s+(?!type\s).*from\s+['"]\.\.\/src\/server\//.test(line) &&
            !/['"]\.\.\/src\/server\/migrations\.js['"]/.test(line)) {
          offenders.push(`${rel}:${i + 1}: static src/server import runs before ORCHESTRA_DATA_DIR isolation`);
        }
      }
    }
  }

  assert.deepEqual(offenders, [], `Found test files missing ORCHESTRA_DATA_DIR isolation:\n${offenders.join('\n')}`);
});

test('inherited ORCHESTRA_DATA_DIR does not leak into sentinel data dir when running tests', async () => {
  const sentinelDir = await mkdtemp(join(tmpdir(), 'orchestra-sentinel-data-'));
  const markerPath = join(sentinelDir, 'sentinel.txt');
  await writeFile(markerPath, 'live-sentinel-untouched\n');

  try {
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST_'))
    );
    const poisonedEnv = {
      ...baseEnv,
      NODE_ENV: 'test',
      ORCHESTRA_DATA_DIR: sentinelDir,
      RELAY_DATA_DIR: sentinelDir,
    };

    // 1. Direct execution of standalone test files that open SQLite / spawn store children.
    for (const testFile of [
      'tests/store-event-transaction.test.ts',
      'tests/schema-migrations.test.ts',
      'tests/attachment-validation.test.ts',
      'tests/tool-schema.test.ts',
      'tests/preview-grant-concurrency.test.ts',
    ]) {
      const res = spawnSync(process.execPath, ['test', '--isolate', '--timeout=60000', testFile], {
        cwd: resolve('.'),
        env: poisonedEnv,
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.equal(res.status, 0, `${testFile} failed with inherited ORCHESTRA_DATA_DIR:\n${res.stdout}\n${res.stderr}`);
      assert.doesNotMatch(res.stderr, /skipping running files/, `${testFile} must actually execute, not skip`);
      assert.match(res.stdout + '\n' + res.stderr, /[1-9]\d*\s+pass\b/, `${testFile} must report executed passing tests`);
    }

    // 2. package.json "test" isolation pattern overrides inherited ORCHESTRA_DATA_DIR.
    const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
    const cmdPrefix = String(pkg.scripts.test).replace(/tests\/\*\.test\.ts$/, 'tests/error-boundary.test.ts');
    execFileSync('sh', ['-c', cmdPrefix], {
      cwd: resolve('.'),
      env: { ...poisonedEnv, PATH: `${dirname(process.execPath)}:${process.env.PATH || ''}` },
      encoding: 'utf8',
      timeout: 60000,
    });

    // 3. Sandbox git test (including mock docker + store) overrides inherited ORCHESTRA_DATA_DIR.
    const sandboxGit = spawnSync(process.execPath, ['test', '--isolate', '--timeout=60000', 'tests/sandbox-git.test.ts'], {
      cwd: resolve('.'),
      env: poisonedEnv,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(sandboxGit.status, 0, `sandbox-git.test.ts failed:\n${sandboxGit.stdout}\n${sandboxGit.stderr}`);

    // Sentinel directory must contain ONLY our original marker file — zero SQLite, lock, or cache files created.
    const entries = await readdir(sentinelDir);
    assert.deepEqual(entries, ['sentinel.txt'], `Inherited ORCHESTRA_DATA_DIR leaked files: ${entries.join(', ')}`);
    assert.equal(await readFile(markerPath, 'utf8'), 'live-sentinel-untouched\n');
  } finally {
    await rm(sentinelDir, { recursive: true, force: true });
  }
});

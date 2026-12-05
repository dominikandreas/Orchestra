import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// README documents that the CLI honors ORCHESTRA_BASE_URL ("use the same
// ORCHESTRA_DATA_DIR and ORCHESTRA_BASE_URL as the service when invoking the
// CLI"). The printed invitation link must use it, with ORCHESTRA taking
// precedence over the legacy RELAY alias.

const { root, dataDir } = await createTempRoot('relay-cli-base-url-');
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const cliPath = join(repoRoot, 'src/server/cli.ts');

function runCli(env: Record<string, string>): string {
  const full: Record<string, string | undefined> = { ...process.env, ORCHESTRA_DATA_DIR: dataDir, RELAY_DATA_DIR: dataDir, ...env };
  // Ensure an unset alias in `env` really is unset, even if the ambient
  // environment happens to define it.
  if (env.ORCHESTRA_BASE_URL === undefined) delete full.ORCHESTRA_BASE_URL;
  if (env.RELAY_BASE_URL === undefined) delete full.RELAY_BASE_URL;
  return String(execFileSync(process.execPath, ['--import', 'tsx', cliPath, 'invite'], {
    encoding: 'utf8',
    env: full,
    cwd: repoRoot,
  }));
}

after(async () => { await cleanupTempRoot(root, null); });

test('CLI invite link honors ORCHESTRA_BASE_URL alone', () => {
  const out = runCli({ ORCHESTRA_BASE_URL: 'https://orchestra.example.test' });
  assert.match(out.trim(), /^https:\/\/orchestra\.example\.test\/onboarding#[A-Za-z0-9_-]+$/);
});

test('CLI invite link falls back to RELAY_BASE_URL and prefers ORCHESTRA when both are set', () => {
  const relayOnly = runCli({ RELAY_BASE_URL: 'https://relay.example.test' });
  assert.match(relayOnly.trim(), /^https:\/\/relay\.example\.test\/onboarding#/);
  const both = runCli({ ORCHESTRA_BASE_URL: 'https://orchestra.example.test', RELAY_BASE_URL: 'https://relay.example.test' });
  assert.match(both.trim(), /^https:\/\/orchestra\.example\.test\/onboarding#/);
});

test('CLI invite link defaults to loopback when neither alias is set', () => {
  const out = runCli({});
  assert.match(out.trim(), /^http:\/\/localhost:4310\/onboarding#/);
});

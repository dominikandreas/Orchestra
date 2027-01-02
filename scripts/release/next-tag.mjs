import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_REGEX = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const PATCH_TAG_REGEX = /^v(\d+)\.(\d+)\.(\d+)$/;

export function parseMajorMinor(version) {
  const match = String(version || '').trim().match(/^(\d+)\.(\d+)\./);
  if (!match) throw new Error(`Invalid package.json version: ${version}`);
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function validateTag(tag) {
  const trimmed = String(tag || '').trim();
  if (!TAG_REGEX.test(trimmed)) {
    throw new Error(`Invalid release tag "${trimmed}". Expected SemVer with "v" prefix (e.g. v0.1.1).`);
  }
  return trimmed;
}

export function computeNextTag({ tags = [], packageVersion, customTag } = {}) {
  const trimmedCustom = typeof customTag === 'string' ? customTag.trim() : '';
  if (trimmedCustom) {
    const tag = validateTag(trimmedCustom);
    return { tag, version: tag.slice(1) };
  }
  const { major, minor } = parseMajorMinor(packageVersion);
  let maxPatch = 0;
  for (const raw of tags) {
    const match = String(raw || '').trim().match(PATCH_TAG_REGEX);
    if (!match) continue;
    const tagMajor = Number(match[1]);
    const tagMinor = Number(match[2]);
    const tagPatch = Number(match[3]);
    if (tagMajor === major && tagMinor === minor && tagPatch > maxPatch) {
      maxPatch = tagPatch;
    }
  }
  const nextPatch = maxPatch + 1;
  const version = `${major}.${minor}.${nextPatch}`;
  return { tag: `v${version}`, version };
}

function runCli() {
  const args = process.argv.slice(2);
  let rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  let customTag = process.env.CUSTOM_TAG || '';
  let githubOutput = false;
  let explicitTags;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root' && args[i + 1]) rootDir = resolve(args[++i]);
    else if (arg === '--custom-tag' && args[i + 1]) customTag = args[++i];
    else if (arg === '--tags' && args[i + 1]) explicitTags = args[++i].split(',').filter(Boolean);
    else if (arg === '--github-output') githubOutput = true;
  }

  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  let tags = explicitTags;
  if (!tags) {
    const out = execFileSync('git', ['-C', rootDir, 'tag', '--list'], { encoding: 'utf8' });
    tags = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  const result = computeNextTag({ tags, packageVersion: pkg.version, customTag });
  if (githubOutput && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${result.tag}\nversion=${result.version}\n`, 'utf8');
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}

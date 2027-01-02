import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_REGEX = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_TAG_REGEX = /^v(\d+)\.(\d+)\.(\d+)$/;

export function getCalVerPrefix(date = new Date()) {
  const resolved = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(resolved.getTime())) {
    throw new Error(`Invalid release date: ${date}`);
  }
  return {
    year: resolved.getUTCFullYear(),
    month: resolved.getUTCMonth() + 1
  };
}

export function validateTag(tag) {
  const trimmed = String(tag || '').trim();
  if (!TAG_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid release tag "${trimmed}". Expected CalVer/SemVer with "v" prefix (e.g. v2027.1.1).`
    );
  }
  return trimmed;
}

export function computeNextTag({ tags = [], date = new Date(), customTag, packageVersion: _packageVersion } = {}) {
  const trimmedCustom = typeof customTag === 'string' ? customTag.trim() : '';
  if (trimmedCustom) {
    const tag = validateTag(trimmedCustom);
    return { tag, version: tag.slice(1) };
  }
  const { year, month } = getCalVerPrefix(date);
  let maxN = 0;
  for (const raw of tags) {
    const match = String(raw || '').trim().match(RELEASE_TAG_REGEX);
    if (!match) continue;
    const tagYear = Number(match[1]);
    const tagMonth = Number(match[2]);
    const tagCounter = Number(match[3]);
    if (tagYear === year && tagMonth === month && tagCounter > maxN) {
      maxN = tagCounter;
    }
  }
  const nextCounter = maxN + 1;
  const version = `${year}.${month}.${nextCounter}`;
  return { tag: `v${version}`, version };
}

function runCli() {
  const args = process.argv.slice(2);
  let rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  let customTag = process.env.CUSTOM_TAG || '';
  let githubOutput = false;
  let explicitTags;
  let date;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--root' && args[i + 1]) rootDir = resolve(args[++i]);
    else if (arg === '--custom-tag' && args[i + 1]) customTag = args[++i];
    else if (arg === '--tags' && args[i + 1]) explicitTags = args[++i].split(',').filter(Boolean);
    else if (arg === '--date' && args[i + 1]) date = args[++i];
    else if (arg === '--github-output') githubOutput = true;
  }

  let tags = explicitTags;
  if (!tags) {
    const out = execFileSync('git', ['-C', rootDir, 'tag', '--list'], { encoding: 'utf8' });
    tags = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  const result = computeNextTag({ tags, date, customTag });
  if (githubOutput && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${result.tag}\nversion=${result.version}\n`, 'utf8');
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}

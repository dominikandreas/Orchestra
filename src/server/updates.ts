import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  readReleaseMetadata,
  releaseFingerprint as sharedReleaseFingerprint
} from '../../scripts/release/fingerprint.mjs';
import { validateTag } from '../../scripts/release/next-tag.mjs';
import { git } from './git.js';
import { httpError } from './http-error.js';
import { admin, all, audit, dataDir as defaultDataDir, decrypt, encrypt, get, put, redact, type Row } from './store.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_UPDATE_REPO = 'dominikandreas/Orchestra';
export const DEFAULT_CHECK_INTERVAL_HOURS = 6;
export const GITHUB_API_BASE = 'https://api.github.com';
export const REPO_REGEX = /^[\w.-]+\/[\w.-]+$/;

export const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
]);

export const TOKEN_ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com'
]);

export const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
export const MAX_METADATA_BYTES = 2 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 500 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 20_000;
export const MAX_REDIRECTS = 5;
const MAX_DISMISSED_TAGS = 20;
export const SAFE_TARBALL_NAME_REGEX = /^[A-Za-z0-9._-]+\.tar\.gz$/;

export interface CurrentInstallInfo {
  version?: string;
  tag?: string;
  sha?: string;
  installType: 'tarball' | 'git' | 'unknown';
}

export interface UpstreamReleaseInfo {
  tag: string;
  version: string;
  name: string;
  sha?: string;
  publishedAt?: string;
  htmlUrl: string;
  body: string;
  assetName?: string;
  assetSha256?: string;
  tarballUrl?: string;
  tarballApiUrl?: string;
  sumsUrl?: string;
  sumsApiUrl?: string;
  manifestUrl?: string;
  manifestApiUrl?: string;
  minBunVersion?: string;
}

export interface UpdateComparison {
  status: 'up-to-date' | 'behind' | 'diverged' | 'unknown';
  updateAvailable: boolean;
  reason: string;
}

export interface PublicUpdateSettings {
  enabled: boolean;
  repo: string;
  intervalHours: number;
  hasToken: boolean;
  envOverrides: {
    enabled: boolean;
    repo: boolean;
    token: boolean;
  };
}

export interface UpdateStatus {
  current: CurrentInstallInfo;
  latest: UpstreamReleaseInfo | null;
  comparison: UpdateComparison;
  updateAvailable: boolean;
  dismissed: boolean;
  dismissedTags: string[];
  checkedAt?: string;
  error?: string;
  rateLimitResetAt?: string;
  settings: PublicUpdateSettings;
  preparedRelease?: {
    id: string;
    tag?: string;
    version?: string;
    sha: string;
    status: string;
    verifiedAt?: string;
    error?: string;
  } | null;
}

export interface UpdateDeps {
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  now?: () => number;
  dataDir?: string;
  installDir?: string;
  runInstall?: (releaseDir: string) => Promise<{ exitCode: number; output: string }>;
  runHealthCheck?: (releaseDir: string) => Promise<{ ok: boolean; output: string }>;
}

export const updateSettingsInputSchema = z.strictObject({
  enabled: z.boolean().optional(),
  repo: z.string().trim().min(3).max(120).optional(),
  intervalHours: z.number().int().min(1).max(168).optional(),
  token: z.string().max(512).nullable().optional()
});

export const dismissUpdateSchema = z.strictObject({
  tag: z.string().trim().min(1).max(64)
});

export const prepareUpdateSchema = z.strictObject({
  tag: z.string().trim().min(1).max(64).optional()
});

let prepareInFlight = false;

export function parseSemver(raw?: string): { major: number; minor: number; patch: number; prerelease?: string } | null {
  if (!raw) return null;
  const match = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
  };
}

export function compareSemver(a?: string, b?: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

export function evaluateUpdateAvailability(
  current: CurrentInstallInfo,
  latest: UpstreamReleaseInfo | null
): UpdateComparison {
  if (!latest) {
    return { status: 'unknown', updateAvailable: false, reason: 'No upstream release information available.' };
  }
  const curSha = current.sha?.toLowerCase();
  const latSha = latest.sha?.toLowerCase();

  if (curSha && latSha) {
    if (curSha === latSha) {
      return { status: 'up-to-date', updateAvailable: false, reason: 'Running commit matches the latest release.' };
    }
    if (current.installType === 'git') {
      const cmp = compareSemver(latest.version || latest.tag, current.version || current.tag);
      if (cmp !== null && cmp > 0) {
        return {
          status: 'behind',
          updateAvailable: true,
          reason: `Git checkout differs from ${latest.tag} and is on an older version.`
        };
      }
      return {
        status: 'diverged',
        updateAvailable: false,
        reason: 'Git checkout commit differs from the latest release (local/development build).'
      };
    }
    return {
      status: 'behind',
      updateAvailable: true,
      reason: `Installed release (${current.tag || curSha.slice(0, 7)}) differs from ${latest.tag}.`
    };
  }

  const cmp = compareSemver(latest.version || latest.tag, current.version || current.tag);
  if (cmp !== null) {
    if (cmp > 0) {
      return {
        status: 'behind',
        updateAvailable: true,
        reason: `Newer release ${latest.tag} is available.`
      };
    }
    return {
      status: 'up-to-date',
      updateAvailable: false,
      reason: 'Installed version is up to date.'
    };
  }

  return { status: 'unknown', updateAvailable: false, reason: 'Unable to compare installed version with latest release.' };
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

export function validateRepoName(repo: string): string {
  const trimmed = repo.trim();
  if (!REPO_REGEX.test(trimmed)) {
    throw httpError(400, 'Repository must match "owner/name" using letters, numbers, dots, hyphens, or underscores.');
  }
  return trimmed;
}

function readStoredSettings(): Record<string, any> {
  return get('settings', 'updates') || {};
}

function readStoredState(): Record<string, any> {
  return get('settings', 'updates_state') || {};
}

function readStateForRepo(repo: string): { state: Record<string, any>; repoMatches: boolean } {
  const state = readStoredState();
  const repoMatches = typeof state.repo === 'string' && state.repo === repo;
  return { state, repoMatches };
}

export function validateReleaseTag(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw httpError(400, 'Invalid release tag.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..')) {
    throw httpError(400, `Invalid release tag "${trimmed}".`);
  }
  try {
    return validateTag(trimmed);
  } catch (err: any) {
    throw httpError(400, err?.message || `Invalid release tag "${trimmed}".`);
  }
}

export function validateAssetName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw httpError(400, 'Invalid release asset filename.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0') || !SAFE_TARBALL_NAME_REGEX.test(trimmed)) {
    throw httpError(400, `Invalid release asset filename "${trimmed}".`);
  }
  return trimmed;
}

export function validateHtmlUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    if (parsed.hostname.toLowerCase() !== 'github.com') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function tryValidateDownloadUrl(raw: unknown, options: { allowLoopback?: boolean } = {}): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    return validateDownloadUrl(raw.trim(), options).toString();
  } catch {
    return undefined;
  }
}

function resolveEffectiveToken(): string | undefined {
  const envToken = process.env.ORCHESTRA_UPDATE_TOKEN?.trim();
  if (envToken) return envToken;
  const stored = readStoredSettings();
  if (!stored.tokenEnc) return undefined;
  try {
    const dec = decrypt(stored.tokenEnc);
    return typeof dec?.token === 'string' && dec.token.trim() ? dec.token.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function getUpdateSettings(): PublicUpdateSettings {
  const stored = readStoredSettings();
  const envEnabled = parseEnvBoolean(process.env.ORCHESTRA_UPDATE_ENABLED);
  const envRepo = process.env.ORCHESTRA_UPDATE_REPO?.trim();
  const envToken = process.env.ORCHESTRA_UPDATE_TOKEN?.trim();

  const repo = envRepo || (typeof stored.repo === 'string' && stored.repo.trim() ? stored.repo.trim() : DEFAULT_UPDATE_REPO);
  const enabled = envEnabled !== undefined ? envEnabled : (typeof stored.enabled === 'boolean' ? stored.enabled : true);
  const intervalHours =
    typeof stored.intervalHours === 'number' && Number.isInteger(stored.intervalHours) && stored.intervalHours >= 1 && stored.intervalHours <= 168
      ? stored.intervalHours
      : DEFAULT_CHECK_INTERVAL_HOURS;
  const hasToken = Boolean(envToken || stored.tokenEnc);

  return {
    enabled,
    repo,
    intervalHours,
    hasToken,
    envOverrides: {
      enabled: envEnabled !== undefined,
      repo: Boolean(envRepo),
      token: Boolean(envToken)
    }
  };
}

export function saveUpdateSettings(
  input: z.infer<typeof updateSettingsInputSchema>,
  actor: string
): PublicUpdateSettings {
  const stored = readStoredSettings();
  const next: Record<string, any> = {
    id: 'updates',
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : true,
    repo: typeof stored.repo === 'string' ? stored.repo : DEFAULT_UPDATE_REPO,
    intervalHours: typeof stored.intervalHours === 'number' ? stored.intervalHours : DEFAULT_CHECK_INTERVAL_HOURS,
    tokenEnc: stored.tokenEnc ?? null
  };

  let repoChanged = false;
  if (input.enabled !== undefined) next.enabled = input.enabled;
  if (input.repo !== undefined) {
    const validRepo = validateRepoName(input.repo);
    if (validRepo !== next.repo) repoChanged = true;
    next.repo = validRepo;
  }
  if (input.intervalHours !== undefined) next.intervalHours = input.intervalHours;
  if (input.token !== undefined) {
    if (input.token === null || input.token.trim() === '') {
      next.tokenEnc = null;
    } else {
      next.tokenEnc = encrypt({ token: input.token.trim() });
    }
  }

  put('settings', next);
  if (repoChanged) {
    const state = readStoredState();
    put('settings', {
      ...state,
      id: 'updates_state',
      etag: undefined,
      release: null,
      error: undefined,
      rateLimitResetAt: undefined
    });
  }
  audit(actor, 'updates.settings', next.repo);
  return getUpdateSettings();
}

export function dismissUpdateTag(tag: string, actor: string): string[] {
  const trimmed = tag.trim();
  if (!trimmed || trimmed.length > 64) {
    throw httpError(400, 'Invalid release tag.');
  }
  const state = readStoredState();
  const existing = Array.isArray(state.dismissedTags)
    ? state.dismissedTags.filter((t: any): t is string => typeof t === 'string')
    : [];
  const next = [...existing.filter((t) => t !== trimmed), trimmed].slice(-MAX_DISMISSED_TAGS);
  put('settings', {
    ...state,
    id: 'updates_state',
    dismissedTags: next
  });
  audit(actor, 'updates.dismiss', trimmed);
  return next;
}

export async function getCurrentInstallInfo(deps: Pick<UpdateDeps, 'dataDir' | 'installDir'> = {}): Promise<CurrentInstallInfo> {
  const root = resolve(deps.installDir || process.cwd());
  const data = deps.dataDir || defaultDataDir;

  let pkgVersion: string | undefined;
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) pkgVersion = pkg.version.trim();
  } catch {}

  // 1. Check release-metadata.json in install root (tarball install)
  const meta = await readReleaseMetadata(root);
  if (meta?.sha) {
    return {
      version: meta.version || pkgVersion,
      tag: meta.tag,
      sha: meta.sha,
      installType: 'tarball'
    };
  }

  // 2. Check git rev-parse HEAD in running checkout (preferred over pending active-release.json)
  if (existsSync(join(root, '.git'))) {
    try {
      const sha = (await git(root, 'rev-parse', 'HEAD')).trim().toLowerCase();
      if (/^[0-9a-f]{40}$/.test(sha)) {
        return {
          version: pkgVersion,
          sha,
          installType: 'git'
        };
      }
    } catch {}
  }

  // 3. Fallback to active-release.json in dataDir when install root has neither metadata nor .git
  try {
    const sel = JSON.parse(await readFile(join(data, 'active-release.json'), 'utf8'));
    if (sel && typeof sel === 'object' && typeof sel.path === 'string' && existsSync(sel.path)) {
      const selMeta = await readReleaseMetadata(sel.path);
      if (selMeta?.sha) {
        return {
          version: selMeta.version || pkgVersion,
          tag: selMeta.tag,
          sha: selMeta.sha,
          installType: 'tarball'
        };
      }
      if (typeof sel.sha === 'string' && /^[0-9a-f]{40}$/i.test(sel.sha)) {
        const isGit = existsSync(join(sel.path, '.git'));
        return {
          version: pkgVersion,
          sha: sel.sha.toLowerCase(),
          installType: isGit ? 'git' : 'tarball'
        };
      }
    }
  } catch {}

  // 4. Fallback to package.json version only
  return {
    version: pkgVersion,
    installType: 'unknown'
  };
}

export function validateDownloadUrl(rawUrl: string, options: { allowLoopback?: boolean } = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw httpError(400, 'Invalid download URL.');
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, 'Download URL must not contain embedded credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (options.allowLoopback && isLoopbackHost(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw httpError(400, 'Download URL must use HTTP(S).');
    }
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw httpError(400, 'Download URL must use HTTPS.');
  }
  if (!ALLOWED_GITHUB_HOSTS.has(host)) {
    throw httpError(400, `Download host "${parsed.hostname}" is not in the allowed GitHub host list.`);
  }
  return parsed;
}

export async function safeFetchWithRedirects(
  rawUrl: string,
  options: {
    fetchImpl?: typeof globalThis.fetch;
    token?: string;
    headers?: Record<string, string>;
    maxRedirects?: number;
    allowLoopback?: boolean;
  } = {}
): Promise<Response> {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const allowLoopback = Boolean(options.allowLoopback);
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = validateDownloadUrl(currentUrl, { allowLoopback });
    const host = parsed.hostname.toLowerCase();
    const headers: Record<string, string> = {
      'User-Agent': 'Orchestra-Updater',
      ...(options.headers || {})
    };
    if (options.token && (TOKEN_ALLOWED_HOSTS.has(host) || (allowLoopback && isLoopbackHost(host)))) {
      headers.Authorization = `Bearer ${options.token}`;
    } else {
      delete headers.Authorization;
      delete headers.authorization;
    }

    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual'
    });

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) {
        throw httpError(502, 'Redirect response missing Location header.');
      }
      if (hop === maxRedirects) {
        throw httpError(502, 'Too many redirects while downloading release asset.');
      }
      const nextUrl = new URL(location, parsed).toString();
      validateDownloadUrl(nextUrl, { allowLoopback });
      currentUrl = nextUrl;
      continue;
    }

    return res;
  }

  throw httpError(502, 'Too many redirects while downloading release asset.');
}

async function readBoundedText(res: Response, maxBytes = MAX_METADATA_BYTES): Promise<string> {
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw httpError(413, `Response exceeds maximum allowed size (${maxBytes} bytes).`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw httpError(413, `Response exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    return buf.toString('utf8');
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    total += buf.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw httpError(413, `Response exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readBoundedJson<T = any>(res: Response, maxBytes = MAX_METADATA_BYTES): Promise<T> {
  const text = await readBoundedText(res, maxBytes);
  return JSON.parse(text) as T;
}

async function downloadToFile(
  url: string,
  destPath: string,
  options: {
    fetchImpl?: typeof globalThis.fetch;
    token?: string;
    maxBytes?: number;
    allowLoopback?: boolean;
  } = {}
): Promise<{ bytes: number; sha256: string }> {
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const res = await safeFetchWithRedirects(url, {
    fetchImpl: options.fetchImpl,
    token: options.token,
    headers: { Accept: 'application/octet-stream' },
    allowLoopback: options.allowLoopback
  });
  if (!res.ok) {
    throw httpError(502, `Download failed with HTTP ${res.status}`);
  }
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (contentLength > maxBytes) {
    throw httpError(413, `Release asset exceeds maximum allowed size (${maxBytes} bytes).`);
  }

  const hash = createHash('sha256');
  let bytes = 0;

  await mkdir(dirname(destPath), { recursive: true });
  const writer = createWriteStream(destPath, { mode: 0o600 });

  try {
    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        bytes += buf.length;
        if (bytes > maxBytes) {
          reader.cancel().catch(() => {});
          throw httpError(413, `Release asset exceeds maximum allowed size (${maxBytes} bytes).`);
        }
        hash.update(buf);
        if (!writer.write(buf)) {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            writer.once('drain', resolveWrite);
            writer.once('error', rejectWrite);
          });
        }
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      bytes = buf.length;
      if (bytes > maxBytes) {
        throw httpError(413, `Release asset exceeds maximum allowed size (${maxBytes} bytes).`);
      }
      hash.update(buf);
      writer.write(buf);
    }

    await new Promise<void>((resolveEnd, rejectEnd) => {
      writer.end(() => resolveEnd());
      writer.once('error', rejectEnd);
    });
    return { bytes, sha256: hash.digest('hex') };
  } catch (err) {
    writer.destroy();
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

export interface TarValidationOptions {
  maxEntries?: number;
  maxExtractedBytes?: number;
}

export function validateTarListing(
  listing: string,
  destDir: string,
  options: TarValidationOptions = {}
): { entryCount: number; totalBytes: number } {
  const maxEntries = options.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxExtractedBytes = options.maxExtractedBytes ?? MAX_EXTRACTED_BYTES;
  const resolvedDest = resolve(destDir);
  const destPrefix = resolvedDest.endsWith(sep) ? resolvedDest : `${resolvedDest}${sep}`;

  let entryCount = 0;
  let totalBytes = 0;
  const declaredSymlinks = new Set<string>();
  const symlinkTargets = new Map<string, string>();

  const normalizeRel = (p: string) =>
    p
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/\/+$/, '');

  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    entryCount++;
    if (entryCount > maxEntries) {
      throw httpError(400, `Archive exceeds maximum entry count (${maxEntries}).`);
    }

    const typeChar = line[0];
    if (!['-', 'd', 'l'].includes(typeChar)) {
      throw httpError(400, `Archive contains unsupported entry type "${typeChar}".`);
    }

    // Standard GNU/BSD tar -tvzf line:
    // -rw-r--r-- 0/0     1234 2026-01-01 00:00 path/to/file
    // lrwxrwxrwx 0/0        0 2026-01-01 00:00 link/path -> target
    const gnuMatch = line.match(/^[dl-][rwxstST-]{9}\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/);
    const bsdMatch = !gnuMatch
      ? line.match(/^[dl-][rwxstST-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+[\d:]+\s+(.+)$/)
      : null;
    const match = gnuMatch || bsdMatch;
    if (!match) {
      throw httpError(400, `Unable to parse archive entry safely: ${line.slice(0, 120)}`);
    }

    const size = Number(match[1]);
    totalBytes += size;
    if (totalBytes > maxExtractedBytes) {
      throw httpError(400, `Archive exceeds maximum extracted size (${maxExtractedBytes} bytes).`);
    }

    let entryPath = match[2];
    let symlinkTarget: string | undefined;

    if (typeChar === 'l') {
      const arrowIdx = entryPath.indexOf(' -> ');
      if (arrowIdx === -1) {
        throw httpError(400, 'Archive contains malformed symlink entry.');
      }
      symlinkTarget = entryPath.slice(arrowIdx + 4);
      entryPath = entryPath.slice(0, arrowIdx);
    }

    if (!entryPath || entryPath.includes('\0') || entryPath.startsWith('/') || entryPath.startsWith('\\') || /^[A-Za-z]:/.test(entryPath)) {
      throw httpError(400, `Archive contains unsafe path: ${entryPath}`);
    }

    const segments = entryPath.replace(/\\/g, '/').split('/');
    if (segments.some((s) => s === '..')) {
      throw httpError(400, `Archive contains path traversal segment: ${entryPath}`);
    }
    if (segments.some((s) => s === '.git')) {
      throw httpError(400, `Archive contains disallowed .git path: ${entryPath}`);
    }

    const normRel = normalizeRel(entryPath);
    if (normRel) {
      const parts = normRel.split('/');
      let prefix = '';
      for (let i = 0; i < parts.length - 1; i++) {
        prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
        if (declaredSymlinks.has(prefix)) {
          throw httpError(400, `Archive entry traverses through a symlink: ${entryPath}`);
        }
      }
    }

    const targetPath = resolve(resolvedDest, entryPath);
    if (targetPath !== resolvedDest && !targetPath.startsWith(destPrefix)) {
      throw httpError(400, `Archive entry escapes destination directory: ${entryPath}`);
    }

    if (typeChar === 'l' && symlinkTarget !== undefined) {
      if (isAbsolute(symlinkTarget) || symlinkTarget.startsWith('\\') || symlinkTarget.includes('\0')) {
        throw httpError(400, `Archive symlink uses absolute target: ${entryPath}`);
      }
      const linkParent = dirname(targetPath);
      const resolvedLinkTarget = resolve(linkParent, symlinkTarget);
      if (resolvedLinkTarget !== resolvedDest && !resolvedLinkTarget.startsWith(destPrefix)) {
        throw httpError(400, `Archive symlink escapes destination directory: ${entryPath} -> ${symlinkTarget}`);
      }
      if (normRel) {
        declaredSymlinks.add(normRel);
        symlinkTargets.set(targetPath, resolvedLinkTarget);
      }
      // Reject chained symlinks that resolve through another declared symlink
      let cursor = resolvedLinkTarget;
      for (let depth = 0; depth < 8; depth++) {
        const next = symlinkTargets.get(cursor);
        if (!next) break;
        if (next !== resolvedDest && !next.startsWith(destPrefix)) {
          throw httpError(400, `Archive symlink chain escapes destination directory: ${entryPath} -> ${symlinkTarget}`);
        }
        if (depth === 7) {
          throw httpError(400, `Archive contains excessive symlink chaining: ${entryPath}`);
        }
        cursor = next;
      }
    }
  }

  return { entryCount, totalBytes };
}

async function verifyExtractedTree(rootDir: string): Promise<void> {
  const resolvedRoot = await realpath(resolve(rootDir));
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`;

  const walk = async (dir: string) => {
    for (const entry of await readdir(dir)) {
      if (entry === '.git') {
        throw httpError(400, `Extracted archive contains disallowed .git entry: ${join(dir, entry)}`);
      }
      const full = join(dir, entry);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        const target = await readlink(full);
        if (isAbsolute(target)) {
          throw httpError(400, `Extracted symlink uses absolute target: ${full}`);
        }
        const resolvedTarget = resolve(dirname(full), target);
        if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(rootPrefix)) {
          throw httpError(400, `Extracted symlink escapes destination directory: ${full}`);
        }
        try {
          const realTarget = await realpath(full);
          if (realTarget !== resolvedRoot && !realTarget.startsWith(rootPrefix)) {
            throw httpError(400, `Extracted symlink escapes destination directory: ${full}`);
          }
        } catch (err: any) {
          if (err?.code !== 'ENOENT') throw err;
        }
      } else if (st.isDirectory()) {
        await walk(full);
      } else if (!st.isFile()) {
        throw httpError(400, `Extracted archive contains unsupported special file: ${full}`);
      }
    }
  };
  await walk(resolvedRoot);
}

export async function safeExtractTarball(
  tarballPath: string,
  targetDir: string,
  options: TarValidationOptions = {}
): Promise<void> {
  const parentDir = dirname(resolve(targetDir));
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const { stdout } = await execFileAsync('tar', ['-tvzf', tarballPath], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }
  });
  validateTarListing(stdout, targetDir, options);

  const tmpExtract = await mkdtemp(join(parentDir, '.tmp-extract-'));
  try {
    await execFileAsync('tar', ['-xzf', tarballPath, '--no-same-owner', '--no-same-permissions', '-C', tmpExtract], {
      maxBuffer: 16 * 1024 * 1024
    });
    await verifyExtractedTree(tmpExtract);
    await rm(targetDir, { recursive: true, force: true }).catch(() => {});
    await rename(tmpExtract, targetDir);
  } catch (err) {
    await rm(tmpExtract, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

function parseRateLimitReset(res: Response, nowMs: number): string {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs > 0) {
      return new Date(nowMs + secs * 1000).toISOString();
    }
  }
  const reset = res.headers.get('x-ratelimit-reset');
  if (reset) {
    const epochSec = Number(reset);
    if (Number.isFinite(epochSec) && epochSec > 0) {
      return new Date(Math.max(nowMs + 60_000, epochSec * 1000)).toISOString();
    }
  }
  return new Date(nowMs + 15 * 60_000).toISOString();
}

export async function getUpdateStatus(deps: UpdateDeps = {}): Promise<UpdateStatus> {
  const settings = getUpdateSettings();
  const { state, repoMatches } = readStateForRepo(settings.repo);
  const current = await getCurrentInstallInfo(deps);
  const latest: UpstreamReleaseInfo | null =
    repoMatches && state.release && typeof state.release === 'object'
      ? (state.release as UpstreamReleaseInfo)
      : null;
  const comparison = evaluateUpdateAvailability(current, latest);
  const dismissedTags: string[] = Array.isArray(state.dismissedTags)
    ? state.dismissedTags.filter((t: any): t is string => typeof t === 'string')
    : [];
  const dismissed = Boolean(latest?.tag && dismissedTags.includes(latest.tag));

  const releases = all('releases');
  const matchingPrepared = latest
    ? releases
        .filter((r) => r.source === 'github-release' && (r.tag === latest.tag || (latest.sha && r.sha === latest.sha)))
        .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0]
    : undefined;

  return {
    current,
    latest,
    comparison,
    updateAvailable: comparison.updateAvailable,
    dismissed,
    dismissedTags,
    checkedAt: repoMatches && typeof state.checkedAt === 'string' ? state.checkedAt : undefined,
    error: repoMatches && typeof state.error === 'string' && state.error ? state.error : undefined,
    rateLimitResetAt: repoMatches && typeof state.rateLimitResetAt === 'string' ? state.rateLimitResetAt : undefined,
    settings,
    preparedRelease: matchingPrepared
      ? {
          id: matchingPrepared.id,
          tag: matchingPrepared.tag,
          version: matchingPrepared.version,
          sha: matchingPrepared.sha,
          status: matchingPrepared.status,
          verifiedAt: matchingPrepared.verifiedAt,
          error: matchingPrepared.error
        }
      : null
  };
}

export async function checkForUpdates(
  options: { force?: boolean } = {},
  deps: UpdateDeps = {}
): Promise<UpdateStatus> {
  const nowMs = (deps.now || Date.now)();
  const settings = getUpdateSettings();
  const repo = validateRepoName(settings.repo);
  const { state, repoMatches } = readStateForRepo(repo);
  const baseState = repoMatches ? state : { ...state, etag: undefined, release: null, rateLimitResetAt: undefined };

  if (!options.force && repoMatches && typeof state.rateLimitResetAt === 'string') {
    const resetMs = Date.parse(state.rateLimitResetAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      return getUpdateStatus(deps);
    }
  }

  const baseUrl = (deps.baseUrl || GITHUB_API_BASE).replace(/\/$/, '');
  const allowLoopback = Boolean(deps.baseUrl && isLoopbackUrl(deps.baseUrl));
  const apiUrl = `${baseUrl}/repos/${repo}/releases/latest`;
  const token = resolveEffectiveToken();

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (repoMatches && typeof state.etag === 'string' && state.etag) {
    headers['If-None-Match'] = state.etag;
  }

  try {
    const res = await safeFetchWithRedirects(apiUrl, {
      fetchImpl: deps.fetch,
      token,
      headers,
      allowLoopback
    });

    if (res.status === 304) {
      put('settings', {
        ...baseState,
        id: 'updates_state',
        repo,
        checkedAt: new Date(nowMs).toISOString(),
        error: undefined,
        rateLimitResetAt: undefined
      });
      return getUpdateStatus(deps);
    }

    if (res.status === 403 || res.status === 429) {
      const rateLimitResetAt = parseRateLimitReset(res, nowMs);
      put('settings', {
        ...baseState,
        id: 'updates_state',
        repo,
        checkedAt: new Date(nowMs).toISOString(),
        error: `GitHub API rate limit reached (HTTP ${res.status}). Backing off until ${rateLimitResetAt}.`,
        rateLimitResetAt
      });
      return getUpdateStatus(deps);
    }

    if (res.status === 404) {
      put('settings', {
        ...baseState,
        id: 'updates_state',
        repo,
        checkedAt: new Date(nowMs).toISOString(),
        error: `No published releases found for ${repo}.`,
        rateLimitResetAt: undefined
      });
      return getUpdateStatus(deps);
    }

    if (!res.ok) {
      put('settings', {
        ...baseState,
        id: 'updates_state',
        repo,
        checkedAt: new Date(nowMs).toISOString(),
        error: `GitHub Releases API returned HTTP ${res.status}.`,
        rateLimitResetAt: undefined
      });
      return getUpdateStatus(deps);
    }

    const payload: any = await readBoundedJson(res);
    const tag = validateReleaseTag(payload?.tag_name);
    const assets: any[] = Array.isArray(payload?.assets) ? payload.assets : [];
    const expectedAssetName = validateAssetName(`orchestra-${tag}.tar.gz`);
    const isSafeTarballAsset = (a: any) =>
      typeof a?.name === 'string' && SAFE_TARBALL_NAME_REGEX.test(a.name) && !a.name.includes('..');
    const tarballAsset = assets.find((a) => a?.name === expectedAssetName) || assets.find(isSafeTarballAsset);
    const sumsAsset = assets.find((a) => a?.name === 'SHA256SUMS');
    const manifestAsset = assets.find((a) => a?.name === 'release-manifest.json');

    const manifestUrl = tryValidateDownloadUrl(manifestAsset?.browser_download_url, { allowLoopback });
    const manifestApiUrl = tryValidateDownloadUrl(manifestAsset?.url, { allowLoopback });
    const sumsUrl = tryValidateDownloadUrl(sumsAsset?.browser_download_url, { allowLoopback });
    const sumsApiUrl = tryValidateDownloadUrl(sumsAsset?.url, { allowLoopback });
    const tarballUrl = tryValidateDownloadUrl(tarballAsset?.browser_download_url, { allowLoopback });
    const tarballApiUrl = tryValidateDownloadUrl(tarballAsset?.url, { allowLoopback });

    let manifestData: any = null;
    const manifestFetchUrl = (token && manifestApiUrl) ? manifestApiUrl : manifestUrl;
    if (manifestFetchUrl) {
      try {
        const mRes = await safeFetchWithRedirects(manifestFetchUrl, {
          fetchImpl: deps.fetch,
          token,
          headers: { Accept: (token && manifestApiUrl) ? 'application/octet-stream' : 'application/json' },
          allowLoopback
        });
        if (mRes.ok) {
          manifestData = await readBoundedJson(mRes);
        }
      } catch {
        // Non-fatal during status check; prepareUpdate strictly requires manifest/sums verification.
      }
    }

    const targetCommitish =
      typeof payload?.target_commitish === 'string' && /^[0-9a-f]{40}$/i.test(payload.target_commitish)
        ? payload.target_commitish.toLowerCase()
        : undefined;
    const manifestSha =
      typeof manifestData?.sha === 'string' && /^[0-9a-f]{40}$/i.test(manifestData.sha)
        ? manifestData.sha.toLowerCase()
        : undefined;

    let resolvedAssetName = expectedAssetName;
    if (typeof manifestData?.assetName === 'string') {
      resolvedAssetName = validateAssetName(manifestData.assetName);
    } else if (typeof tarballAsset?.name === 'string') {
      resolvedAssetName = validateAssetName(tarballAsset.name);
    }

    const release: UpstreamReleaseInfo = {
      tag,
      version:
        (typeof manifestData?.version === 'string' && manifestData.version.trim()) ||
        tag.replace(/^v/, ''),
      name: typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : tag,
      sha: manifestSha || targetCommitish,
      publishedAt:
        (typeof payload?.published_at === 'string' && payload.published_at) ||
        (typeof manifestData?.publishedAt === 'string' && manifestData.publishedAt) ||
        undefined,
      htmlUrl:
        validateHtmlUrl(payload?.html_url) ||
        `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
      body: typeof payload?.body === 'string' ? payload.body : '',
      assetName: resolvedAssetName,
      assetSha256:
        typeof manifestData?.assetSha256 === 'string' && /^[0-9a-f]{64}$/i.test(manifestData.assetSha256)
          ? manifestData.assetSha256.toLowerCase()
          : undefined,
      tarballUrl,
      tarballApiUrl,
      sumsUrl,
      sumsApiUrl,
      manifestUrl,
      manifestApiUrl,
      minBunVersion: typeof manifestData?.minBunVersion === 'string' ? manifestData.minBunVersion : undefined
    };

    const nextEtag = res.headers.get('etag') || undefined;
    put('settings', {
      ...baseState,
      id: 'updates_state',
      repo,
      etag: nextEtag,
      release,
      checkedAt: new Date(nowMs).toISOString(),
      error: undefined,
      rateLimitResetAt: undefined
    });

    return getUpdateStatus(deps);
  } catch (err: any) {
    const safeMsg = String(redact(err?.message || String(err)));
    put('settings', {
      ...baseState,
      id: 'updates_state',
      repo,
      checkedAt: new Date(nowMs).toISOString(),
      error: safeMsg
    });
    return getUpdateStatus(deps);
  }
}

async function defaultRunInstall(releaseDir: string, data: string): Promise<{ exitCode: number; output: string }> {
  const cacheDir = join(data, 'bun-cache', 'self-release');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['install', '--frozen-lockfile'], {
      cwd: releaseDir,
      env: { ...process.env, BUN_INSTALL_CACHE_DIR: cacheDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 300_000);
    const collect = (b: Buffer) => {
      output = (output + b.toString()).slice(-100_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('bun install timed out'));
      else resolvePromise({ exitCode: code ?? 1, output });
    });
  });
}

export async function defaultRunHealthCheck(releaseDir: string): Promise<{ ok: boolean; output: string }> {
  const tmpData = await mkdtemp(join(tmpdir(), 'orchestra-update-health-'));
  const script = `
    const { createApp } = await import('./src/server/app.ts');
    const app = await createApp();
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      if (!res.ok) throw new Error('Health endpoint returned HTTP ' + res.status);
      console.log(await res.text());
    } finally {
      await app.close();
    }
  `;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolvePromise, reject) => {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        // Run smoke check in test mode so background pollers and external services stay idle.
        NODE_ENV: 'test',
        ORCHESTRA_DATA_DIR: tmpData,
        RELAY_DATA_DIR: tmpData
      };
      delete childEnv.ORCHESTRA_TLS_CERT;
      delete childEnv.ORCHESTRA_TLS_KEY;
      delete childEnv.RELAY_TLS_CERT;
      delete childEnv.RELAY_TLS_KEY;

      child = spawn(process.execPath, ['-e', script], {
        cwd: releaseDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let output = '';
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        try { child?.kill('SIGKILL'); } catch {}
      }, 60_000);
      const collect = (b: Buffer) => {
        output = (output + b.toString()).slice(-100_000);
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (timedOut) resolvePromise({ ok: false, output: `${output}\nHealth check timed out` });
        else resolvePromise({ ok: code === 0, output });
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
}

export async function prepareUpdate(
  actor: string,
  options: { tag?: string } = {},
  deps: UpdateDeps = {}
): Promise<Row> {
  const user = get('users', actor);
  if (!user || user.disabled || !admin(user)) {
    throw httpError(403, 'Active administrator required');
  }
  if (prepareInFlight || all('releases').some((r) => r.status === 'building')) {
    throw httpError(409, 'Another update is already building.');
  }
  if (all('jobs').some((j) => ['running', 'queued'].includes(j.status))) {
    throw httpError(409, 'Wait for active jobs to finish or cancel them before preparing an update.');
  }

  prepareInFlight = true;
  const data = deps.dataDir || defaultDataDir;
  let releaseRecord: Row | undefined;
  let releaseDir = '';
  let downloadDir = '';
  let log = '';

  const appendLog = (line: string) => {
    log = `${log}${line}\n`.slice(-100_000);
    if (releaseRecord) {
      put('releases', { id: releaseRecord.id, log: String(redact(log)) });
    }
  };

  try {
    let status = await getUpdateStatus(deps);
    if (!status.latest || (options.tag && status.latest.tag !== options.tag)) {
      status = await checkForUpdates({ force: true }, deps);
    }
    const latest = status.latest;
    if (!latest) {
      throw httpError(400, status.error || 'No upstream release is available to prepare.');
    }
    if (options.tag && latest.tag !== options.tag) {
      throw httpError(400, `Requested tag ${options.tag} does not match latest upstream release ${latest.tag}.`);
    }
    const validTag = validateReleaseTag(latest.tag);
    const allowLoopback = Boolean(deps.baseUrl && isLoopbackUrl(deps.baseUrl));
    const token = resolveEffectiveToken();
    const tarballFetchUrl = (token && latest.tarballApiUrl) ? latest.tarballApiUrl : latest.tarballUrl;
    const sumsFetchUrl = (token && latest.sumsApiUrl) ? latest.sumsApiUrl : latest.sumsUrl;
    const manifestFetchUrl = (token && latest.manifestApiUrl) ? latest.manifestApiUrl : latest.manifestUrl;

    if (!tarballFetchUrl) {
      throw httpError(400, `Release ${validTag} is missing a tarball asset.`);
    }
    if (!sumsFetchUrl && !manifestFetchUrl) {
      throw httpError(400, `Release ${validTag} is missing checksum verification assets (SHA256SUMS / release-manifest.json).`);
    }

    const expectedAssetName = validateAssetName(latest.assetName || `orchestra-${validTag}.tar.gz`);

    releaseRecord = put('releases', {
      source: 'github-release',
      tag: latest.tag,
      version: latest.version,
      sha: latest.sha || '',
      releaseUrl: latest.htmlUrl,
      releaseNotes: latest.body || '',
      status: 'building',
      actor,
      log: ''
    });
    audit(actor, 'updates.prepare', releaseRecord.id);

    downloadDir = await mkdtemp(join(tmpdir(), 'orchestra-update-dl-'));
    releaseDir = join(data, 'releases', releaseRecord.id);

    appendLog(`Downloading verification metadata for ${latest.tag}...`);

    let manifestSha256: string | undefined;
    let manifestSha: string | undefined;
    let manifestVersion: string | undefined;

    if (manifestFetchUrl) {
      const mRes = await safeFetchWithRedirects(manifestFetchUrl, {
        fetchImpl: deps.fetch,
        token,
        headers: { Accept: (token && latest.manifestApiUrl) ? 'application/octet-stream' : 'application/json' },
        allowLoopback
      });
      if (!mRes.ok) {
        throw httpError(502, `Failed to download release-manifest.json (HTTP ${mRes.status}).`);
      }
      const manifest: any = await readBoundedJson(mRes);
      if (manifest?.tag !== validTag) {
        throw httpError(400, `Manifest tag mismatch: expected ${validTag}, got ${manifest?.tag}.`);
      }
      const manifestAssetName = validateAssetName(manifest?.assetName);
      if (manifestAssetName !== expectedAssetName) {
        throw httpError(400, `Manifest assetName mismatch: expected ${expectedAssetName}, got ${manifestAssetName}.`);
      }
      if (typeof manifest?.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(manifest.sha)) {
        throw httpError(400, 'Manifest is missing a valid 40-character commit SHA.');
      }
      if (latest.sha && manifest.sha.toLowerCase() !== latest.sha.toLowerCase()) {
        throw httpError(400, 'Manifest SHA does not match release SHA.');
      }
      if (typeof manifest?.assetSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(manifest.assetSha256)) {
        throw httpError(400, 'Manifest is missing a valid SHA-256 digest.');
      }
      manifestSha = manifest.sha.toLowerCase();
      manifestSha256 = manifest.assetSha256.toLowerCase();
      manifestVersion = typeof manifest.version === 'string' ? manifest.version : latest.version;
    }

    let sumsSha256: string | undefined;
    if (sumsFetchUrl) {
      const sRes = await safeFetchWithRedirects(sumsFetchUrl, {
        fetchImpl: deps.fetch,
        token,
        headers: { Accept: (token && latest.sumsApiUrl) ? 'application/octet-stream' : 'text/plain' },
        allowLoopback
      });
      if (!sRes.ok) {
        throw httpError(502, `Failed to download SHA256SUMS (HTTP ${sRes.status}).`);
      }
      const sums = parseSha256Sums(await readBoundedText(sRes));
      sumsSha256 = sums.get(expectedAssetName);
      if (!sumsSha256) {
        throw httpError(400, `SHA256SUMS does not contain an entry for ${expectedAssetName}.`);
      }
    }

    if (manifestSha256 && sumsSha256 && manifestSha256 !== sumsSha256) {
      throw httpError(400, 'SHA256SUMS digest does not match release-manifest.json assetSha256.');
    }
    const expectedDigest = manifestSha256 || sumsSha256;
    if (!expectedDigest) {
      throw httpError(400, 'No verified SHA-256 digest available for release tarball.');
    }

    const resolvedDownloadDir = resolve(downloadDir);
    const tarballPath = resolve(resolvedDownloadDir, expectedAssetName);
    if (!tarballPath.startsWith(`${resolvedDownloadDir}${sep}`)) {
      throw httpError(400, `Invalid release asset path "${expectedAssetName}".`);
    }
    appendLog(`Downloading ${expectedAssetName}...`);
    const dl = await downloadToFile(tarballFetchUrl, tarballPath, {
      fetchImpl: deps.fetch,
      token,
      allowLoopback
    });
    if (dl.sha256 !== expectedDigest) {
      throw httpError(400, `Checksum mismatch for ${expectedAssetName}: expected ${expectedDigest}, got ${dl.sha256}.`);
    }
    appendLog(`Verified SHA-256 digest: ${dl.sha256}`);

    appendLog(`Extracting release into ${releaseDir}...`);
    await safeExtractTarball(tarballPath, releaseDir);

    const meta = await readReleaseMetadata(releaseDir);
    if (!meta?.sha) {
      throw httpError(400, 'Extracted release is missing a valid release-metadata.json.');
    }
    const resolvedSha = manifestSha || latest.sha?.toLowerCase() || meta.sha;
    if (meta.sha !== resolvedSha) {
      throw httpError(400, `Extracted release-metadata.json SHA (${meta.sha}) does not match expected SHA (${resolvedSha}).`);
    }

    appendLog('Installing dependencies (bun install --frozen-lockfile)...');
    const installRes = deps.runInstall
      ? await deps.runInstall(releaseDir)
      : await defaultRunInstall(releaseDir, data);
    if (installRes.output) appendLog(installRes.output);
    if (installRes.exitCode !== 0) {
      throw httpError(500, `bun install --frozen-lockfile exited with code ${installRes.exitCode}.`);
    }

    appendLog('Running /api/health smoke check...');
    const healthRes = deps.runHealthCheck
      ? await deps.runHealthCheck(releaseDir)
      : await defaultRunHealthCheck(releaseDir);
    if (healthRes.output) appendLog(healthRes.output);
    if (!healthRes.ok) {
      throw httpError(500, 'Release /api/health smoke check failed.');
    }

    const artifactDigest = await sharedReleaseFingerprint(releaseDir, { includePublic: true });
    appendLog(`Computed release fingerprint: ${artifactDigest}`);

    const ready = put('releases', {
      id: releaseRecord.id,
      path: releaseDir,
      sha: resolvedSha,
      version: manifestVersion || meta.version || latest.version,
      evidenceSha: resolvedSha,
      artifactDigest,
      health: 'passed',
      verifiedAt: new Date().toISOString(),
      status: 'ready',
      log: String(redact(log))
    });
    return ready;
  } catch (err: any) {
    if (releaseDir) {
      await rm(releaseDir, { recursive: true, force: true }).catch(() => {});
    }
    const safeError = String(redact(err?.message || String(err)));
    if (releaseRecord) {
      put('releases', {
        id: releaseRecord.id,
        status: 'failed',
        error: safeError,
        log: String(redact(log))
      });
    }
    if (typeof err?.statusCode === 'number') throw err;
    throw httpError(500, safeError);
  } finally {
    prepareInFlight = false;
    if (downloadDir) {
      await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function startUpdateChecker(deps: UpdateDeps = {}): () => void {
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.BUN_TEST)) {
    return () => {};
  }

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(async () => {
      if (stopped) return;
      try {
        const settings = getUpdateSettings();
        if (settings.enabled) {
          await checkForUpdates({}, deps);
        }
      } catch {
        // Errors are recorded in updates_state; never crash the background poller.
      }
      const nextSettings = getUpdateSettings();
      const baseMs = Math.max(1, nextSettings.intervalHours) * 3600_000;
      const jitter = Math.round((Math.random() * 0.2 - 0.1) * baseMs);
      scheduleNext(baseMs + jitter);
    }, delayMs);
    timer.unref?.();
  };

  scheduleNext(30_000);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

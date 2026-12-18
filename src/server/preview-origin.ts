import type http from 'node:http';
import { tlsCertPath } from './env.js';
import { MAX_PREVIEW_BASE_ORIGIN_LENGTH } from '../shared/deployment-preview-settings.js';
import {
  PREVIEW_SUBDOMAIN_LABEL_RE,
  RESERVED_SYSTEM_PREVIEW_LABEL_RE,
  isValidNamedPreviewLabel,
  normalizePreviewSubdomain,
  slugifyPreviewSubdomain,
  validatePreviewSubdomain,
  type PreviewSubdomainValidationResult
} from '../shared/preview-subdomain.js';

export {
  PREVIEW_SUBDOMAIN_LABEL_RE,
  RESERVED_SYSTEM_PREVIEW_LABEL_RE,
  isValidNamedPreviewLabel,
  normalizePreviewSubdomain,
  slugifyPreviewSubdomain,
  validatePreviewSubdomain,
  type PreviewSubdomainValidationResult
};

/**
 * Per-deployment preview origins.
 *
 * When a preview base domain is configured every deployment is served from its
 * own browser origin `<label>.<base>` (label derived from the deployment id).
 * The Host header selects the deployment, grants and session cookies are bound
 * to that exact host, and nothing is served from the bare base in per-deployment mode.
 *
 * This module is deliberately free of store/network dependencies so the host,
 * label, cookie and request-metadata rules can be unit tested in isolation.
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL_REGEX = /^d-([0-9a-f]{32})$/;
const CONSOLE_LABEL_REGEX = /^c-([0-9a-f]{32})$/;

/** Reserved path prefix on a deployment origin; never proxied to the application. */
export const ISOLATED_PATH_PREFIX = '/__orchestra';
export const ISOLATED_COOKIE_PREFIX = 'orch_pv2_';

export type PreviewOriginConfig =
  | {
      mode: 'origin';
      scheme: 'http' | 'https';
      hostname: string;
      port?: number;
      /** `hostname[:port]`: everything after `<label>.` in a deployment Host header. */
      suffix: string;
      /** Scheme + suffix: the bare base origin, which never serves a deployment. */
      baseOrigin: string;
      secure: boolean;
    }
  | { mode: 'unconfigured' }
  | { mode: 'invalid'; error: string };

// Preserve precedence for the explicit preview BASE_URL and BASE_DOMAIN aliases.
function env(name: string): string {
  return (process.env[`RELAY_${name}`] || process.env[`ORCHESTRA_${name}`] || '').trim();
}

export function isValidPreviewHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 200) return false;
  const labels = hostname.split('.');
  if (!labels.every(l => PREVIEW_SUBDOMAIN_LABEL_RE.test(l))) return false;
  // Reject IPv4-looking names: wildcard subdomains cannot exist on an IP.
  if (/^\d+$/.test(labels[labels.length - 1])) return false;
  return true;
}

/** Parse an explicit public preview origin before URL normalization can hide invalid syntax. */
export function parsePreviewBaseOrigin(input: unknown): Exclude<PreviewOriginConfig, { mode: 'unconfigured' }> {
  const invalid = { mode: 'invalid', error: 'Preview base origin must be an HTTP(S) URL with a DNS hostname and optional port, without credentials, path, query or fragment.' } as const;
  if (typeof input !== 'string' || input.length > MAX_PREVIEW_BASE_ORIGIN_LENGTH || /[\x00-\x1f\x7f]/.test(input)) return invalid;
  const raw = input.trim();
  const match = /^https?:\/\/([a-z0-9.-]+)(?::(\d{1,5}))?\/?$/i.exec(raw);
  if (!match || !isValidPreviewHostname(match[1].toLowerCase())) return invalid;
  if (match[2] !== undefined && !(Number(match[2]) >= 1 && Number(match[2]) <= 65535)) return invalid;
  try {
    const u = new URL(raw);
    // URL also normalizes default ports and alternate IP spellings.
    if (!isValidPreviewHostname(u.hostname)) return invalid;
    const secure = u.protocol === 'https:';
    return {
      mode: 'origin', scheme: secure ? 'https' : 'http', hostname: u.hostname,
      port: u.port ? Number(u.port) : undefined, suffix: u.host, baseOrigin: u.origin, secure
    };
  } catch {
    return invalid;
  }
}

/**
 * Resolve the preview isolation mode from the environment (read on every call so
 * operators and tests can change it without a module reload).
 *
 *  - `ORCHESTRA_PREVIEW_BASE_URL` (e.g. `https://preview.example.com`,
 *    `http://localhost:4311`): scheme, wildcard base host and optional port.
 *  - `ORCHESTRA_PREVIEW_BASE_DOMAIN` (e.g. `preview.example.com`, `*.preview.example.com`,
 *    `localhost:4311`): scheme is https when a TLS certificate is configured, else http.
 *    Omitting the public port uses the scheme default, not the listener port.
 */
export function previewOriginConfig(): PreviewOriginConfig {
  const baseUrl = env('PREVIEW_BASE_URL');
  const baseDomain = env('PREVIEW_BASE_DOMAIN');
  if (baseUrl) return parsePreviewBaseOrigin(baseUrl);
  if (baseDomain) {
    const m = baseDomain.replace(/^\*\./, '').match(/^([^:]+)(?::(\d{1,5}))?$/);
    if (!m || !isValidPreviewHostname(m[1])) return { mode: 'invalid', error: 'Invalid preview base domain: expected a DNS name and optional port.' };
    if (m[2] && !(Number(m[2]) >= 1 && Number(m[2]) <= 65535)) return { mode: 'invalid', error: 'Invalid preview base port.' };
    const cfg = parsePreviewBaseOrigin(`${tlsCertPath() ? 'https' : 'http'}://${m[1]}${m[2] ? `:${m[2]}` : ''}`);
    return cfg.mode === 'origin' ? cfg : { mode: 'invalid', error: 'Invalid preview base domain: expected a DNS name and optional port.' };
  }
  return { mode: 'unconfigured' };
}

/** DNS label for a deployment: `d-` + 32 lowercase hex digits (<= 63 chars). */
export function deploymentLabel(id: string): string {
  if (!UUID_REGEX.test(id)) throw new Error('Invalid deployment ID');
  return `d-${id.replace(/-/g, '').toLowerCase()}`;
}

export function deploymentIdFromLabel(label: string): string | undefined {
  const m = label.match(LABEL_REGEX);
  if (!m) return undefined;
  const h = m[1];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** DNS label for a console: `c-` + 32 lowercase hex digits (<= 63 chars). */
export function consoleLabel(id: string): string {
  if (!UUID_REGEX.test(id)) throw new Error('Invalid console ID');
  return `c-${id.replace(/-/g, '').toLowerCase()}`;
}

export function consoleIdFromLabel(label: string): string | undefined {
  const m = label.match(CONSOLE_LABEL_REGEX);
  if (!m) return undefined;
  const h = m[1];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export type NamedPreviewTarget = { kind: 'deployment' | 'console'; id: string };
export type ResolveNamedPreviewTarget = (label: string) => NamedPreviewTarget | undefined;

export type ResolvedPreviewHost =
  | { kind: 'deployment'; id: string; label: string; host: string; origin: string; isUuidLabel: boolean }
  | { kind: 'console'; id: string; label: string; host: string; origin: string; isUuidLabel: boolean }
  | { kind: 'base' }
  | { kind: 'unknown' };

/**
 * Exact Host matching. Only `<label>.<hostname>[:port]` for the configured base is
 * accepted: no other port, no trailing dot, no upper case, no extra labels. X-Forwarded-Host
 * is never consulted; a reverse proxy must preserve the public Host header.
 */
export function resolvePreviewHost(
  hostHeader: unknown,
  cfg: Extract<PreviewOriginConfig, { mode: 'origin' }>,
  resolveNamed?: ResolveNamedPreviewTarget
): ResolvedPreviewHost {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0 || hostHeader.length > 300) return { kind: 'unknown' };
  if (hostHeader !== hostHeader.toLowerCase()) return { kind: 'unknown' };
  if (hostHeader === cfg.suffix) return { kind: 'base' };
  const dot = hostHeader.indexOf('.');
  if (dot < 1 || hostHeader.slice(dot + 1) !== cfg.suffix) return { kind: 'unknown' };
  const label = hostHeader.slice(0, dot);
  const depId = deploymentIdFromLabel(label);
  if (depId) return { kind: 'deployment', id: depId, label, host: hostHeader, origin: `${cfg.scheme}://${hostHeader}`, isUuidLabel: true };
  const conId = consoleIdFromLabel(label);
  if (conId) return { kind: 'console', id: conId, label, host: hostHeader, origin: `${cfg.scheme}://${hostHeader}`, isUuidLabel: true };
  if (resolveNamed && isValidNamedPreviewLabel(label)) {
    const target = resolveNamed(label);
    if (target && (target.kind === 'deployment' || target.kind === 'console') && target.id) {
      return { kind: target.kind, id: target.id, label, host: hostHeader, origin: `${cfg.scheme}://${hostHeader}`, isUuidLabel: false };
    }
  }
  return { kind: 'unknown' };
}

export function isolatedCookieName(label: string, secure: boolean): string {
  return `${secure ? '__Host-' : ''}${ISOLATED_COOKIE_PREFIX}${label}`;
}

export function isolatedSessionCookie(label: string, secret: string, secure: boolean): string {
  return `${isolatedCookieName(label, secure)}=${secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}`;
}

/**
 * All values for a cookie name. A sibling origin can toss same-named cookies with a
 * Domain attribute; accepting any valid duplicate prevents that from locking the user out.
 */
export function cookieValues(header: string | undefined, name: string): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    if (part.slice(0, i).trim() === name) values.push(part.slice(i + 1).trim());
  }
  return values;
}

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * CSRF / cross-origin gate for authenticated deployment traffic.
 *
 * Sibling deployments are *same-site* on a real registrable domain, so SameSite cookies
 * alone do not stop deployment A from making credentialed requests to deployment B.
 * Using Fetch Metadata plus Origin: anything not same-origin (or user-initiated) may only be a
 * top-level GET/HEAD navigation; sub-resource loads, fetches and framing are refused, and a
 * state-changing request whose Origin is not this deployment's own origin is refused.
 */
export function crossOriginRequestBlocked(req: http.IncomingMessage, ownOrigin: string): string | undefined {
  const method = (req.method || 'GET').toUpperCase();
  const safe = method === 'GET' || method === 'HEAD';
  const site = one(req.headers['sec-fetch-site']);
  if (site && site !== 'same-origin' && site !== 'none') {
    const mode = one(req.headers['sec-fetch-mode']);
    const dest = one(req.headers['sec-fetch-dest']);
    if (!(safe && mode === 'navigate' && (!dest || dest === 'document'))) return 'Cross-origin requests to a deployment are not allowed';
  }
  const origin = one(req.headers.origin);
  if (origin !== undefined && origin !== ownOrigin && !safe) return 'Cross-origin state-changing requests are not allowed';
  return undefined;
}

/** The preview WebSocket Origin must be exactly the deployment's own origin; absent is rejected. */
export function isolatedWebSocketOriginValid(req: http.IncomingMessage, ownOrigin: string): boolean {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origin === ownOrigin;
}

export function isServiceWorkerScriptRequest(req: http.IncomingMessage): boolean {
  return String(one(req.headers['service-worker']) || '').toLowerCase() === 'script';
}

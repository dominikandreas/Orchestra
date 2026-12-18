import { dashboardListenerPort, previewListenerPort, tlsCertPath } from './env.js';
import {
  PREVIEW_SUBDOMAIN_LABEL_RE,
  parsePreviewBaseOrigin,
  previewOriginConfig,
  slugifyPreviewSubdomain,
  validatePreviewSubdomain,
  type PreviewOriginConfig
} from './preview-origin.js';
import { all, audit, del, get, put, token, transaction } from './store.js';
import type { ApiPreviewOrigin } from '../shared/api-types.js';
import type { DeploymentPreviewSettings } from '../shared/deployment-preview-settings.js';

const SETTINGS_ID = 'deploymentPreviews';
export const PREVIEW_ORIGIN_REQUIRED = 'Isolated preview origin is not configured. Ask an administrator to configure Settings → Deployment Previews (/settings?tab=deployment-previews), or set ORCHESTRA_PREVIEW_BASE_URL.';
type IsolatedConfig = Extract<PreviewOriginConfig, { mode: 'origin' }>;
export type FixedPreviewConfig = { mode: 'fixed'; source: 'settings'; baseOrigin: string; host: string; generation: string };
type EffectivePreviewConfig =
  | FixedPreviewConfig
  | (Exclude<PreviewOriginConfig, { mode: 'unconfigured' }> & { source: 'settings' | 'environment' })
  | { mode: 'unconfigured'; source: 'none' };

const DASHBOARD_URL_REQUIRED = 'Set ORCHESTRA_BASE_URL to the public dashboard URL (including its public port if non-default) for forwarded, proxied or remote previews. Without it, only direct local dashboard and preview listeners are supported.';
const DASHBOARD_COLLISION = 'The preview base and its generated preview hosts must be separate from the Orchestra dashboard origin.';
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?$/i;
const HOST_HEADER = /^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/i;

function parseDashboardUrl(raw: string): URL | undefined {
  const url = /^https?:\/\/[^/]/i.test(raw) && !/[\x00-\x20\x7f\\]/.test(raw) ? URL.parse(raw) : null;
  return url && url.port !== '0' && !url.username && !url.password ? url : undefined;
}

function effectivePort(url: URL): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

function collidesWithDashboard(cfg: IsolatedConfig, candidate: URL): boolean {
  const hostname = candidate.hostname.replace(/\.$/, '');
  const dot = hostname.indexOf('.');
  const label = dot > 0 ? hostname.slice(0, dot) : '';
  // A generated or named preview hostname is unsafe even on a different port: cookies are not port-scoped.
  return (hostname === cfg.hostname && effectivePort(candidate) === (cfg.port ?? (cfg.secure ? 443 : 80))) ||
    (dot > 0 && hostname.slice(dot + 1) === cfg.hostname && PREVIEW_SUBDOMAIN_LABEL_RE.test(label));
}

export type PreviewTargetRef = { kind: 'deployment' | 'console'; id: string };

/** Safe public preview-origin metadata exposed in /api/state without leaking invalid errors or secrets. */
export function getPublicPreviewOrigin(host?: unknown): ApiPreviewOrigin {
  const cfg = effectivePreviewConfig(host !== undefined ? { host } : undefined);
  if (cfg.mode === 'origin') {
    return { mode: 'origin', baseOrigin: cfg.baseOrigin, suffix: cfg.suffix, scheme: cfg.scheme };
  }
  return { mode: cfg.mode };
}

function previewBaseHostname(): string | undefined {
  const stored = get('system', SETTINGS_ID);
  if (stored?.mode === 'fixed') return undefined;
  if (stored?.mode !== undefined && stored.mode !== 'origin') return undefined;
  const cfg = stored ? parsePreviewBaseOrigin(stored.baseOrigin) : previewOriginConfig();
  return cfg.mode === 'origin' ? cfg.hostname : undefined;
}

export function previewSubdomainCollidesWithDashboard(label: string, dashboardHost?: unknown): boolean {
  const baseHostname = previewBaseHostname();
  if (!baseHostname) return false;
  const candidateHost = `${label}.${baseHostname}`;
  const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
  const dashboard = configured ? parseDashboardUrl(configured) : undefined;
  if (dashboard && dashboard.hostname.replace(/\.$/, '').toLowerCase() === candidateHost) {
    return true;
  }
  if (typeof dashboardHost === 'string' && HOST_HEADER.test(dashboardHost)) {
    const reqOrigin = parseDashboardUrl(`http://${dashboardHost}`);
    if (reqOrigin && reqOrigin.hostname.replace(/\.$/, '').toLowerCase() === candidateHost) {
      return true;
    }
  }
  return false;
}

export function isPreviewSubdomainTaken(label: string, exclude?: PreviewTargetRef): boolean {
  for (const d of all('deployments')) {
    if (exclude?.kind === 'deployment' && d.id === exclude.id) continue;
    if (d.previewSubdomain === label) return true;
  }
  for (const c of all('consoles')) {
    if (exclude?.kind === 'console' && c.id === exclude.id) continue;
    if (c.previewSubdomain === label) return true;
  }
  return false;
}

export function resolvePreviewSubdomainForCreate(params: {
  previewSubdomain?: string | null;
  customName?: string | null;
  dashboardHost?: unknown;
  exclude?: PreviewTargetRef;
}): string | null {
  if (params.previewSubdomain !== undefined) {
    const check = validatePreviewSubdomain(params.previewSubdomain);
    if (!check.ok) throw Object.assign(Error(check.error), { statusCode: 400 });
    if (check.value === null) return null;
    if (previewSubdomainCollidesWithDashboard(check.value, params.dashboardHost)) {
      throw Object.assign(Error('Preview subdomain collides with the dashboard hostname.'), { statusCode: 400 });
    }
    if (isPreviewSubdomainTaken(check.value, params.exclude)) {
      throw Object.assign(Error(`Preview subdomain "${check.value}" is already in use.`), { statusCode: 409 });
    }
    return check.value;
  }
  const slug = slugifyPreviewSubdomain(params.customName);
  if (!slug) return null;
  if (previewSubdomainCollidesWithDashboard(slug, params.dashboardHost)) return null;
  if (isPreviewSubdomainTaken(slug, params.exclude)) return null;
  return slug;
}

export function resolvePreviewSubdomainForUpdate(params: {
  previewSubdomain: string | null;
  dashboardHost?: unknown;
  self: PreviewTargetRef;
}): string | null {
  const check = validatePreviewSubdomain(params.previewSubdomain);
  if (!check.ok) throw Object.assign(Error(check.error), { statusCode: 400 });
  if (check.value === null) return null;
  if (previewSubdomainCollidesWithDashboard(check.value, params.dashboardHost)) {
    throw Object.assign(Error('Preview subdomain collides with the dashboard hostname.'), { statusCode: 400 });
  }
  if (isPreviewSubdomainTaken(check.value, params.self)) {
    throw Object.assign(Error(`Preview subdomain "${check.value}" is already in use.`), { statusCode: 409 });
  }
  return check.value;
}

export function revokePreviewGrantsForTarget(target: PreviewTargetRef): void {
  for (const g of all('previewGrants')) {
    if (target.kind === 'console') {
      if (g.consoleId === target.id && !g.deploymentId && !g.previewId) {
        del('previewGrants', g.id);
      }
    } else if ((g.deploymentId === target.id || g.previewId === target.id) && !g.consoleId) {
      del('previewGrants', g.id);
    }
  }
}

function dashboardSeparationError(cfg: IsolatedConfig, request?: { host: unknown }): string | undefined {
  const scheme = tlsCertPath() ? 'https' : 'http';
  const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
  const dashboard = configured ? parseDashboardUrl(configured) : undefined;
  if (configured && !dashboard) return DASHBOARD_URL_REQUIRED;
  if (dashboard && collidesWithDashboard(cfg, dashboard)) return DASHBOARD_COLLISION;

  const port = dashboardListenerPort();
  const hasDirectDashboardPort = Number.isInteger(port) && port > 0 && port <= 65535;
  if (hasDirectDashboardPort && collidesWithDashboard(cfg, new URL(`${scheme}://localhost:${port}`))) {
    return DASHBOARD_COLLISION;
  }
  if (!dashboard) {
    // Without a declared public origin, assume only the direct-local topology. Listener
    // ports are not evidence of separation for public/translated endpoints.
    const localPreview = cfg.hostname === 'localhost' || cfg.hostname.endsWith('.localhost');
    const publicPreviewPort = cfg.port ?? (cfg.secure ? 443 : 80);
    if (!hasDirectDashboardPort || !localPreview || cfg.scheme !== scheme ||
        publicPreviewPort !== previewListenerPort() || publicPreviewPort === port) return DASHBOARD_URL_REQUIRED;
  }

  // The actual dashboard Host is only a request-local veto, not an origin declaration.
  // Never use Forwarded or X-Forwarded-*; they can be supplied by the client.
  if (request) {
    const host = request.host;
    const dashboardProtocol = dashboard?.protocol ?? `${scheme}:`;
    const requestOrigin = typeof host === 'string' && HOST_HEADER.test(host)
      ? parseDashboardUrl(`${dashboardProtocol}//${host}`) : undefined;
    if (requestOrigin && collidesWithDashboard(cfg, requestOrigin)) return DASHBOARD_COLLISION;
    if (!dashboard && (!requestOrigin || typeof host !== 'string' || !LOOPBACK_HOST.test(host) ||
        effectivePort(requestOrigin) !== port)) return DASHBOARD_URL_REQUIRED;
  }
}

function resolveEffectivePreviewConfig(stored: ReturnType<typeof get>, request?: { host: unknown }): EffectivePreviewConfig {
  const source = stored ? 'settings' : 'environment';
  if (stored?.mode === 'fixed') {
    const cfg = parseFixedPreviewConfig(stored.baseOrigin, stored.generation, request);
    return typeof cfg === 'string' ? { mode: 'invalid', source: 'settings', error: cfg } : cfg;
  }
  if (stored?.mode !== undefined && stored.mode !== 'origin') {
    return { mode: 'invalid', source: 'settings', error: 'Unknown saved preview mode.' };
  }
  const cfg = stored ? parsePreviewBaseOrigin(stored.baseOrigin) : previewOriginConfig();
  if (cfg.mode === 'unconfigured') return { mode: 'unconfigured', source: 'none' };
  if (cfg.mode === 'invalid') return { ...cfg, source };
  const error = dashboardSeparationError(cfg, request);
  return error ? { mode: 'invalid', source, error } : { ...cfg, source };
}

/** Resolve once per link, HTTP request or upgrade. No listener restart or cache invalidation needed. */
export function effectivePreviewConfig(request?: { host: unknown }): EffectivePreviewConfig {
  return resolveEffectivePreviewConfig(get('system', SETTINGS_ID), request);
}

export function getDeploymentPreviewSettings(host: unknown): DeploymentPreviewSettings {
  const stored = get('system', SETTINGS_ID);
  const saved = stored && parsePreviewBaseOrigin(stored.baseOrigin);
  const cfg = resolveEffectivePreviewConfig(stored, { host });
  const savedBaseOrigin = saved?.mode === 'origin' ? saved.baseOrigin : null;
  const effective: DeploymentPreviewSettings['effective'] = cfg.mode === 'origin'
    ? { mode: 'origin', source: cfg.source, baseOrigin: cfg.baseOrigin }
    : cfg.mode === 'fixed' ? { mode: 'fixed', source: cfg.source, baseOrigin: cfg.baseOrigin } : cfg;
  return { savedBaseOrigin, ...(stored?.mode === 'fixed' ? { savedMode: 'fixed' as const } : {}), effective };
}

function parseFixedPreviewConfig(baseOrigin: unknown, generation: unknown, request?: { host: unknown }): FixedPreviewConfig | string {
  const cfg = parsePreviewBaseOrigin(baseOrigin);
  if (cfg.mode !== 'origin' || !cfg.secure) return 'Fixed-host previews require a dedicated HTTPS origin with no path.';
  const dashboard = parseDashboardUrl(process.env.ORCHESTRA_BASE_URL || '');
  if (!dashboard) return 'Fixed-host previews require ORCHESTRA_BASE_URL set to the canonical dashboard URL.';
  const requestOrigin = request && typeof request.host === 'string' && HOST_HEADER.test(request.host)
    ? parseDashboardUrl(`${dashboard.protocol}//${request.host}`) : undefined;
  if (request && !requestOrigin) return 'Cannot verify the dashboard request Host.';
  if (cfg.hostname === 'localhost' || dashboard.hostname.replace(/\.$/, '') === cfg.hostname || requestOrigin?.hostname.replace(/\.$/, '') === cfg.hostname) {
    return 'The fixed preview hostname must differ from the dashboard hostname even on a different port.';
  }
  if (typeof generation !== 'string' || !/^[\w-]{43}$/.test(generation)) return 'Save the fixed preview setting again to regenerate its credentials.';
  return { mode: 'fixed', source: 'settings', baseOrigin: cfg.baseOrigin, host: cfg.suffix, generation };
}

export function saveDeploymentPreviewSettings(baseOrigin: string | null, actorId: string, host: unknown, mode: 'origin' | 'fixed' = 'origin'): DeploymentPreviewSettings {
  let canonical: string | null = null;
  const generation = mode === 'fixed' ? token() : null;
  if (baseOrigin !== null) {
    if (mode === 'fixed') {
      const cfg = parseFixedPreviewConfig(baseOrigin, generation, { host });
      if (typeof cfg === 'string') throw Object.assign(Error(cfg), { statusCode: 400 });
      canonical = cfg.baseOrigin;
    } else {
      const cfg = parsePreviewBaseOrigin(baseOrigin);
      if (cfg.mode === 'invalid') throw Object.assign(Error(cfg.error), { statusCode: 400 });
      const error = dashboardSeparationError(cfg, { host });
      if (error) throw Object.assign(Error(error), { statusCode: 400 });
      canonical = cfg.baseOrigin;
    }
  }
  return transaction(() => {
    if (canonical === null) del('system', SETTINGS_ID);
    else put('system', { id: SETTINGS_ID, baseOrigin: canonical, mode, generation });
    audit(actorId, canonical === null ? 'deployment-previews.reset' : 'deployment-previews.configure', SETTINGS_ID);
    return getDeploymentPreviewSettings(host);
  });
}

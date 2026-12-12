import { getPreviewOriginUrl, isSameOriginPreviewAllowed } from './deployments/lifecycle.js';
import { dashboardListenerPort, previewListenerPort, tlsCertPath } from './env.js';
import {
  consoleIdFromLabel, deploymentIdFromLabel, parsePreviewBaseOrigin, previewOriginConfig,
  type PreviewOriginConfig
} from './preview-origin.js';
import { audit, del, get, put, transaction } from './store.js';
import type { DeploymentPreviewSettings } from '../shared/deployment-preview-settings.js';

const SETTINGS_ID = 'deploymentPreviews';
export const SHARED_PREVIEW_COLLISION = 'The environment preview URL (ORCHESTRA_PREVIEW_URL or RELAY_PREVIEW_URL) must use a separate origin from the Orchestra dashboard.';
const SHARED_PREVIEW_DASHBOARD_REQUIRED = 'Configure ORCHESTRA_BASE_URL (or RELAY_BASE_URL) with the public Orchestra dashboard URL, including any forwarded port, before using a shared loopback preview URL.';
type IsolatedConfig = Extract<PreviewOriginConfig, { mode: 'origin' }>;
type EffectivePreviewConfig =
  | (Exclude<PreviewOriginConfig, { mode: 'legacy' }> & { source: 'settings' | 'environment' })
  | { mode: 'legacy'; sharedUrl?: string; sameOriginAllowed: boolean };

function parseDashboardUrl(raw: string): URL | undefined {
  const url = URL.parse(raw);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.port !== '0' ? url : undefined;
}

// Dashboard base URLs may include a path; separation compares their origins.
// Local candidates come from the dashboard listener, not request headers.
function dashboardOrigins() {
  const scheme = tlsCertPath() ? 'https' : 'http';
  const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
  const dashboard = configured ? parseDashboardUrl(configured) : undefined;
  const port = dashboardListenerPort();
  const origins = dashboard ? [dashboard] : [];
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      origins.push(new URL(`${scheme}://${host}:${port}`));
    }
  }
  return { scheme, configured, dashboard, origins };
}

function dashboardSeparationError(cfg: IsolatedConfig, savingFromHost?: { host: unknown }): string | undefined {
  const { scheme, configured, dashboard, origins } = dashboardOrigins();
  // When saving without a public URL, only trust literal loopback Host values.
  const host = savingFromHost?.host;
  const local = !configured && typeof host === 'string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?$/i.test(host)
    ? parseDashboardUrl(`${scheme}://${host}`) : undefined;
  if ((configured && !dashboard) || (savingFromHost && !dashboard && !local)) {
    return 'Configure ORCHESTRA_BASE_URL as the public dashboard origin before configuring Deployment Previews remotely.';
  }
  if (local) origins.push(local);
  for (const candidate of origins) {
    const hostname = candidate.hostname.replace(/\.$/, '');
    const dashboardPort = Number(candidate.port || (candidate.protocol === 'https:' ? 443 : 80));
    const previewPort = cfg.port ?? (cfg.secure ? 443 : 80);
    const dot = hostname.indexOf('.');
    const label = hostname.slice(0, dot);
    // A generated hostname is unsafe even on a different port: cookies are not port-scoped.
    if ((hostname === cfg.hostname && dashboardPort === previewPort) ||
        (dot > 0 && hostname.slice(dot + 1) === cfg.hostname &&
          (deploymentIdFromLabel(label) || consoleIdFromLabel(label)))) {
      return 'The preview base and its generated preview hosts must be separate from the Orchestra dashboard origin.';
    }
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '');
  // URL parsing canonicalizes alternate IPv4 and IPv6 spellings first.
  return host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d{1,3}){3}$/.test(host) || host === '[::1]';
}

function parseSharedPreviewUrl(raw: string): URL | undefined {
  // The legacy link builder appends /open. Query/fragment delimiters (including
  // empty ones) would swallow that path; credentials are not valid preview origins.
  // Keep path prefixes for existing reverse proxies that strip them.
  if (!/^https?:\/\/[^/?#@\\]+(?:\/[^?#\\]*)?$/i.test(raw) || /[\s\x00-\x1f\x7f]/.test(raw)) return undefined;
  const url = URL.parse(raw);
  return url && url.port !== '0' ? url : undefined;
}

function isDirectLoopbackPreview(url: URL, scheme: string): boolean {
  const publicPort = Number(url.port || (scheme === 'https' ? 443 : 80));
  const localDashboardPort = dashboardListenerPort();
  return url.protocol === scheme + ':' && url.pathname === '/' &&
    publicPort === previewListenerPort() && Number.isInteger(localDashboardPort) &&
    localDashboardPort > 0 && localDashboardPort <= 65535 && publicPort !== localDashboardPort;
}

function resolveEffectivePreviewConfig(stored: ReturnType<typeof get>): EffectivePreviewConfig {
  const source = stored ? 'settings' : 'environment';
  const cfg = stored ? parsePreviewBaseOrigin(stored.baseOrigin) : previewOriginConfig();
  if (cfg.mode === 'invalid') return { ...cfg, source };
  if (cfg.mode === 'origin') {
    const error = dashboardSeparationError(cfg);
    return error ? { mode: 'invalid', source, error } : { ...cfg, source };
  }

  // Preserve the legacy helpers' ORCHESTRA-first precedence independently of
  // previewOriginConfig's RELAY-first base and localhost-promotion rules.
  const sharedUrl = getPreviewOriginUrl();
  const sameOriginAllowed = isSameOriginPreviewAllowed();
  if (sharedUrl) {
    const url = parseSharedPreviewUrl(sharedUrl);
    if (!url) {
      return { mode: 'invalid', source, error: 'The environment preview URL (ORCHESTRA_PREVIEW_URL or RELAY_PREVIEW_URL) is invalid.' };
    }
    if (!sameOriginAllowed) {
      const { scheme, configured, dashboard, origins } = dashboardOrigins();
      if (origins.some(candidate => url.origin === candidate.origin)) {
        return { mode: 'invalid', source, error: SHARED_PREVIEW_COLLISION };
      }
      // Keep direct local installs working without trusting request headers.
      // A translated loopback endpoint cannot be inferred from listener ports;
      // require the operator to declare the actual public dashboard URL.
      if (!dashboard && isLoopbackHostname(url.hostname) &&
          (configured || !isDirectLoopbackPreview(url, scheme))) {
        return { mode: 'invalid', source, error: SHARED_PREVIEW_DASHBOARD_REQUIRED };
      }
    }
  }
  return { mode: 'legacy', sharedUrl, sameOriginAllowed };
}

/** Resolve once per link, HTTP request or upgrade. No listener restart or cache invalidation needed. */
export function effectivePreviewConfig(): EffectivePreviewConfig {
  return resolveEffectivePreviewConfig(get('system', SETTINGS_ID));
}

export function getDeploymentPreviewSettings(): DeploymentPreviewSettings {
  const stored = get('system', SETTINGS_ID);
  const saved = stored && parsePreviewBaseOrigin(stored.baseOrigin);
  const cfg = resolveEffectivePreviewConfig(stored);
  const savedBaseOrigin = saved?.mode === 'origin' ? saved.baseOrigin : null;
  const effective: DeploymentPreviewSettings['effective'] = cfg.mode === 'origin'
    ? { mode: 'origin', source: cfg.source, baseOrigin: cfg.baseOrigin }
    : cfg.mode === 'invalid' ? cfg
    : cfg.sharedUrl ? { mode: 'shared-sandbox', source: 'environment' }
    : cfg.sameOriginAllowed ? { mode: 'same-origin', source: 'environment' }
    : { mode: 'unconfigured', source: 'none' };
  return { savedBaseOrigin, effective };
}

export function saveDeploymentPreviewSettings(baseOrigin: string | null, actorId: string, host: unknown): DeploymentPreviewSettings {
  let canonical: string | null = null;
  if (baseOrigin !== null) {
    const cfg = parsePreviewBaseOrigin(baseOrigin);
    if (cfg.mode === 'invalid') throw Object.assign(Error(cfg.error), { statusCode: 400 });
    const error = dashboardSeparationError(cfg, { host });
    if (error) throw Object.assign(Error(error), { statusCode: 400 });
    canonical = cfg.baseOrigin;
  }
  return transaction(() => {
    if (canonical === null) del('system', SETTINGS_ID);
    else put('system', { id: SETTINGS_ID, baseOrigin: canonical });
    audit(actorId, canonical === null ? 'deployment-previews.reset' : 'deployment-previews.configure', SETTINGS_ID);
    return getDeploymentPreviewSettings();
  });
}

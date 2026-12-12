import { dashboardListenerPort, tlsCertPath } from './env.js';
import {
  consoleIdFromLabel, deploymentIdFromLabel, parsePreviewBaseOrigin, previewOriginConfig,
  type PreviewOriginConfig
} from './preview-origin.js';
import { audit, del, get, put, transaction } from './store.js';
import type { DeploymentPreviewSettings } from '../shared/deployment-preview-settings.js';

const SETTINGS_ID = 'deploymentPreviews';
export const PREVIEW_ORIGIN_REQUIRED = 'Isolated preview origin is not configured. Ask an administrator to configure Settings → Deployment Previews (/settings?tab=deployment-previews), or set ORCHESTRA_PREVIEW_BASE_URL.';
type IsolatedConfig = Extract<PreviewOriginConfig, { mode: 'origin' }>;
type EffectivePreviewConfig =
  | (Exclude<PreviewOriginConfig, { mode: 'unconfigured' }> & { source: 'settings' | 'environment' })
  | { mode: 'unconfigured'; source: 'none' };

function parseDashboardUrl(raw: string): URL | undefined {
  const url = URL.parse(raw);
  return url && (url.protocol === 'http:' || url.protocol === 'https:') && url.port !== '0' ? url : undefined;
}

// Dashboard base URLs may include a path; separation compares their origins.
// The direct loopback listener addresses are additional collision vetoes, not public origins.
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

function dashboardSeparationError(cfg: IsolatedConfig, request?: { host: unknown; saving?: boolean }): string | undefined {
  const { scheme, configured, dashboard, origins } = dashboardOrigins();
  // When saving without a public URL, only trust literal loopback Host values.
  const host = request?.host;
  const local = typeof host === 'string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?$/i.test(host)
    ? parseDashboardUrl(`${scheme}://${host}`) : undefined;
  if ((configured && !dashboard) || (request?.saving && !dashboard && !local)) {
    return 'Configure ORCHESTRA_BASE_URL as the public dashboard origin before configuring Deployment Previews remotely.';
  }
  // A dashboard request Host can veto a collision; it never authorizes preview traffic.
  const requestOrigin = typeof host === 'string' && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)
    ? parseDashboardUrl(`${scheme}://${host}`) : local;
  if (requestOrigin) origins.push(requestOrigin);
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

function resolveEffectivePreviewConfig(stored: ReturnType<typeof get>, request?: { host: unknown }): EffectivePreviewConfig {
  const source = stored ? 'settings' : 'environment';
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

export function getDeploymentPreviewSettings(): DeploymentPreviewSettings {
  const stored = get('system', SETTINGS_ID);
  const saved = stored && parsePreviewBaseOrigin(stored.baseOrigin);
  const cfg = resolveEffectivePreviewConfig(stored);
  const savedBaseOrigin = saved?.mode === 'origin' ? saved.baseOrigin : null;
  const effective: DeploymentPreviewSettings['effective'] = cfg.mode === 'origin'
    ? { mode: 'origin', source: cfg.source, baseOrigin: cfg.baseOrigin }
    : cfg;
  return { savedBaseOrigin, effective };
}

export function saveDeploymentPreviewSettings(baseOrigin: string | null, actorId: string, host: unknown): DeploymentPreviewSettings {
  let canonical: string | null = null;
  if (baseOrigin !== null) {
    const cfg = parsePreviewBaseOrigin(baseOrigin);
    if (cfg.mode === 'invalid') throw Object.assign(Error(cfg.error), { statusCode: 400 });
    const error = dashboardSeparationError(cfg, { host, saving: true });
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

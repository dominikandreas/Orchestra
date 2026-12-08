import { tlsCertPath } from '../env.js';
import { put, token, hash, type Row } from '../store.js';
import { ISOLATED_PATH_PREFIX, deploymentLabel, previewOriginConfig } from '../preview-origin.js';
import { getPreviewOriginUrl, isSameOriginPreviewAllowed } from './lifecycle.js';
export function deploymentLink(p: Row, userId: string, baseUrlOrHost: string | (() => string), prefix = 'deployment') {
  const iso = previewOriginConfig();
  if (iso.mode === 'invalid') throw Object.assign(Error(iso.error), { statusCode: 400 });
  if (iso.mode === 'origin') {
    // Per-deployment origin: <label>.<base>. No dashboard-origin link is ever generated.
    let label: string;
    try { label = deploymentLabel(p.id); } catch { throw Object.assign(Error('Invalid deployment ID'), { statusCode: 400 }); }
    const dashboard = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
    if (dashboard) {
      let dashboardOrigin: string | undefined;
      try { dashboardOrigin = new URL(dashboard).origin; } catch {}
      if (dashboardOrigin === iso.baseOrigin) {
        throw Object.assign(Error('ORCHESTRA_PREVIEW_BASE_DOMAIN must not be the Orchestra dashboard origin.'), { statusCode: 400 });
      }
    }
    const host = `${label}.${iso.suffix}`;
    const raw = token();
    put('previewGrants', { hash: hash(raw), previewId: p.id, deploymentId: p.id, userId, host, expires: Date.now() + 10 * 60000 });
    return `${iso.scheme}://${host}${ISOLATED_PATH_PREFIX}/open#${raw}`;
  }

  const previewUrl = getPreviewOriginUrl();
  const rootRaw = typeof baseUrlOrHost === 'function' ? baseUrlOrHost() : baseUrlOrHost;
  const root = rootRaw.startsWith('http://') || rootRaw.startsWith('https://')
    ? rootRaw
    : `${tlsCertPath() ? 'https' : 'http'}://${rootRaw}`;
  const sameOriginAllowed = isSameOriginPreviewAllowed();

  if (previewUrl) {
    let parsedPreview: URL;
    try {
      parsedPreview = new URL(previewUrl);
    } catch {
      throw Object.assign(Error(`Invalid RELAY_PREVIEW_URL: ${previewUrl}`), { statusCode: 400 });
    }
    if (!sameOriginAllowed) {
      let parsedRoot: URL | undefined;
      try {
        parsedRoot = new URL(root);
      } catch {}
      if (parsedRoot && parsedPreview.origin === parsedRoot.origin) {
        throw Object.assign(
          Error('RELAY_PREVIEW_URL must use a separate origin from the Orchestra dashboard unless RELAY_ALLOW_SAME_ORIGIN_PREVIEW=1 is explicitly enabled.'),
          { statusCode: 400 }
        );
      }
    }
    const raw = token();
    put('previewGrants', { hash: hash(raw), previewId: p.id, deploymentId: p.id, userId, expires: Date.now() + 10 * 60000 });
    return `${previewUrl}/open#${raw}`;
  }

  if (!sameOriginAllowed) {
    throw Object.assign(
      Error('Isolated preview origin is not configured. Set ORCHESTRA_PREVIEW_BASE_DOMAIN for per-deployment origins (recommended), or set RELAY_PREVIEW_URL to a dedicated preview origin (for example http://localhost:4311), or set RELAY_ALLOW_SAME_ORIGIN_PREVIEW=1 to explicitly allow unsafe same-origin proxying.'),
      { statusCode: 400 }
    );
  }

  const raw = token();
  put('previewGrants', { hash: hash(raw), previewId: p.id, deploymentId: p.id, userId, expires: Date.now() + 10 * 60000 });
  return `${root.replace(/\/+$/, '')}/${prefix}/${p.id}/open#${raw}`;
}
export function previewLink(p: Row, userId: string, baseUrlOrHost: string | (() => string)) {
  return deploymentLink(p, userId, baseUrlOrHost, 'preview');
}


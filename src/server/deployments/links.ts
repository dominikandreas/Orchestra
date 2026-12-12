import { tlsCertPath } from '../env.js';
import { put, token, hash, type Row } from '../store.js';
import { ISOLATED_PATH_PREFIX, consoleLabel, deploymentLabel } from '../preview-origin.js';
import { SHARED_PREVIEW_COLLISION, effectivePreviewConfig } from '../deployment-preview-settings.js';

function buildPreviewLink(
  kind: 'deployment' | 'console',
  target: Row,
  userId: string,
  baseUrlOrHost: string | (() => string),
  prefix: string
): string {
  const iso = effectivePreviewConfig();
  if (iso.mode === 'invalid') throw Object.assign(Error(iso.error), { statusCode: 400 });

  const makeGrantPayload = (raw: string, host?: string) => ({
    hash: hash(raw),
    ...(kind === 'console'
      ? { consoleId: target.id, projectId: target.projectId }
      : { previewId: target.id, deploymentId: target.id }),
    userId,
    ...(host ? { host } : {}),
    expires: Date.now() + 10 * 60000
  });

  if (iso.mode === 'origin') {
    // Per-target origin: <label>.<base>. No dashboard-origin link is ever generated.
    let label: string;
    try {
      label = kind === 'console' ? consoleLabel(target.id) : deploymentLabel(target.id);
    } catch {
      throw Object.assign(Error(kind === 'console' ? 'Invalid console ID' : 'Invalid deployment ID'), { statusCode: 400 });
    }
    const host = `${label}.${iso.suffix}`;
    const raw = token();
    put('previewGrants', makeGrantPayload(raw, host));
    return `${iso.scheme}://${host}${ISOLATED_PATH_PREFIX}/open#${raw}`;
  }

  const { sharedUrl: previewUrl, sameOriginAllowed } = iso;
  if (!previewUrl && !sameOriginAllowed) {
    throw Object.assign(
      Error('Isolated preview origin is not configured. Ask an administrator to configure Settings → Deployment Previews (/settings?tab=deployment-previews). Environment configuration (such as ORCHESTRA_PREVIEW_BASE_URL or RELAY_PREVIEW_URL) is also supported.'),
      { statusCode: 400 }
    );
  }
  const rootRaw = typeof baseUrlOrHost === 'function' ? baseUrlOrHost() : baseUrlOrHost;
  const root =
    rootRaw.startsWith('http://') || rootRaw.startsWith('https://')
      ? rootRaw
      : `${tlsCertPath() ? 'https' : 'http'}://${rootRaw}`;

  if (previewUrl) {
    if (!sameOriginAllowed) {
      // Keep a last check against the dashboard base supplied for this link,
      // even though the installation-wide resolver checks configured origins.
      if (new URL(previewUrl).origin === URL.parse(root)?.origin) {
        throw Object.assign(
          Error(SHARED_PREVIEW_COLLISION),
          { statusCode: 400 }
        );
      }
    }
    const raw = token();
    put('previewGrants', makeGrantPayload(raw));
    return `${previewUrl}/open#${raw}`;
  }

  const raw = token();
  put('previewGrants', makeGrantPayload(raw));
  return `${root.replace(/\/+$/, '')}/${prefix}/${target.id}/open#${raw}`;
}

export function deploymentLink(p: Row, userId: string, baseUrlOrHost: string | (() => string), prefix = 'deployment') {
  return buildPreviewLink('deployment', p, userId, baseUrlOrHost, prefix);
}

export function previewLink(p: Row, userId: string, baseUrlOrHost: string | (() => string)) {
  return deploymentLink(p, userId, baseUrlOrHost, 'preview');
}

export function consolePreviewLink(c: Row, userId: string, baseUrlOrHost: string | (() => string)) {
  return buildPreviewLink('console', c, userId, baseUrlOrHost, 'console');
}

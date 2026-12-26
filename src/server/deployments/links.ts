import { put, token, hash, type Row } from '../store.js';
import { ISOLATED_PATH_PREFIX, consoleLabel, deploymentLabel, isValidNamedPreviewLabel } from '../preview-origin.js';
import { PREVIEW_ORIGIN_REQUIRED, effectivePreviewConfig } from '../deployment-preview-settings.js';
import { fixedDeploymentLink } from './fixed.js';

function buildPreviewLink(kind: 'deployment' | 'console', target: Row, userId: string, dashboardHost?: unknown): string {
  const iso = effectivePreviewConfig({ host: dashboardHost });
  if (iso.mode === 'fixed') {
    if (kind === 'console') throw Object.assign(Error('Console web previews are not supported in fixed-host mode. Dashboard terminals are unchanged.'), { statusCode: 400 });
    return fixedDeploymentLink(iso, target.id, userId);
  }
  if (iso.mode !== 'origin') {
    throw Object.assign(Error(iso.mode === 'invalid' ? iso.error : PREVIEW_ORIGIN_REQUIRED), { statusCode: 400 });
  }
  let label: string;
  if (typeof target.previewSubdomain === 'string' && target.previewSubdomain.length > 0) {
    if (!isValidNamedPreviewLabel(target.previewSubdomain)) {
      throw Object.assign(Error('Invalid preview subdomain'), { statusCode: 400 });
    }
    label = target.previewSubdomain;
  } else {
    try {
      label = kind === 'console' ? consoleLabel(target.id) : deploymentLabel(target.id);
    } catch {
      throw Object.assign(Error(kind === 'console' ? 'Invalid console ID' : 'Invalid deployment ID'), { statusCode: 400 });
    }
  }
  const host = `${label}.${iso.suffix}`;
  if (kind === 'deployment' && target.publicAccess === true) return `${iso.scheme}://${host}/`;
  const raw = token();
  put('previewGrants', {
    hash: hash(raw),
    ...(kind === 'console' ? { consoleId: target.id, projectId: target.projectId } : { deploymentId: target.id }),
    userId,
    host,
    expires: Date.now() + 10 * 60000
  });
  return `${iso.scheme}://${host}${ISOLATED_PATH_PREFIX}/open#${raw}`;
}

export function deploymentLink(p: Row, userId: string, dashboardHost?: unknown) {
  return buildPreviewLink('deployment', p, userId, dashboardHost);
}

export function consolePreviewLink(c: Row, userId: string, dashboardHost?: unknown) {
  return buildPreviewLink('console', c, userId, dashboardHost);
}

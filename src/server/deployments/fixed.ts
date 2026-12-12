import type http from 'node:http';
import { pipeline } from 'node:stream/promises';
import { effectivePreviewConfig, type FixedPreviewConfig } from '../deployment-preview-settings.js';
import { ISOLATED_PATH_PREFIX } from '../preview-origin.js';
import { canProject, del, get, hash, put, token, transaction, type Row } from '../store.js';
import { DOCKER_CONTAINER_ID, UUID_REGEX, touchDeploymentLastUsed } from './lifecycle.js';
import { createFixedRelayPool } from './fixed-admission.js';
import { openFixedTransport } from './fixed-transport.js';

const OPEN = `${ISOLATED_PATH_PREFIX}/fixed/open`;
const CLAIM = `${ISOLATED_PATH_PREFIX}/fixed/claim`;
const WORKLOAD = '/__orchestra_workload/';
const SECRET = /^[\w-]{43}$/;
const WORKLOAD_PATH = /^\/__orchestra_workload\/([\w-]{43})(\/[a-zA-Z0-9._~/-]*)$/;
const GRANT_MS = 60_000;
const ACCESS_MS = 15 * 60_000;
const relays = createFixedRelayPool();

// Deliberately disjoint from the legacy cookie flow: no legacy `hash` or `claimed`
// fields. The digest-keyed records use the existing preview expiry/removal cleanup.
const recordId = (secret: string) => `fixed-${hash(secret)}`;

function targetFor(userId: string, deploymentId: string): Row | undefined {
  const user = get('users', userId);
  const p = get('deployments', deploymentId);
  if (!user || user.disabled || !p || p.status !== 'running' ||
      typeof p.previewInstance !== 'string' || !UUID_REGEX.test(p.previewInstance) ||
      typeof p.containerId !== 'string' || !DOCKER_CONTAINER_ID.test(p.containerId) ||
      !Number.isInteger(p.containerPort) || p.containerPort < 1 || p.containerPort > 65535 || !canProject(user, p.projectId)) return;
  return p;
}

// Deployments already running when upgraded have no instance marker. Every new
// Orchestra launch/replacement assigns a new one, and captures the immutable Docker ID.
const instance = (p: Row) => JSON.stringify([p.previewInstance, p.containerId, p.containerPort, p.created, p.projectId]);

export function fixedDeploymentLink(cfg: FixedPreviewConfig, deploymentId: string, userId: string): string {
  const p = targetFor(userId, deploymentId);
  if (!p) throw Object.assign(Error('Deployment is not available for fixed-host preview. Restart deployments created before fixed-host instance tracking.'), { statusCode: 403 });
  const secret = token();
  put('previewGrants', {
    id: recordId(secret), phase: 'fixed-link', deploymentId, userId, host: cfg.host, generation: cfg.generation,
    instance: instance(p), expires: Date.now() + GRANT_MS
  });
  return `${cfg.baseOrigin}${OPEN}#${secret}`;
}

function validRecord(cfg: FixedPreviewConfig, raw: string, phase: 'fixed-link' | 'fixed-access') {
  const g = get('previewGrants', recordId(raw));
  if (!g || g.phase !== phase || g.host !== cfg.host || g.generation !== cfg.generation || !(g.expires > Date.now())) return;
  const target = targetFor(g.userId, g.deploymentId);
  if (target && g.instance === instance(target)) return { g, target };
}

function claim(cfg: FixedPreviewConfig, raw: string) {
  return transaction(() => {
    // Settings can change while the body is arriving. Never exchange stale grants.
    const current = effectivePreviewConfig();
    if (current.mode !== 'fixed' || current.generation !== cfg.generation || current.host !== cfg.host) return;
    const valid = validRecord(current, raw, 'fixed-link');
    if (!valid) return;
    const secret = token();
    del('previewGrants', valid.g.id);
    put('previewGrants', { ...valid.g, id: recordId(secret), phase: 'fixed-access', expires: Date.now() + ACCESS_MS });
    return `${WORKLOAD}${secret}/`;
  });
}

// Do not rely on Node/Bun's first-value handling for singleton browser headers.
function metadata(req: http.IncomingMessage) {
  const relevant = new Set(['host', 'origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'service-worker']);
  const result = new Map<string, string>();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase();
    if (!relevant.has(name)) continue;
    if (result.has(name)) return;
    result.set(name, req.rawHeaders[i + 1]);
  }
  return result;
}

function headers(csp: string, type: string) {
  return {
    'Content-Security-Policy': csp,
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off'
  };
}

function sendText(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, headers("default-src 'none'; sandbox; frame-ancestors 'none'", 'text/plain; charset=utf-8'));
  res.end(message);
}

function shell(res: http.ServerResponse, cfg: FixedPreviewConfig) {
  const nonce = token();
  res.writeHead(200, {
    ...headers(`default-src 'none'; script-src 'nonce-${nonce}'; connect-src ${cfg.baseOrigin}${CLAIM}; frame-src ${cfg.baseOrigin}${WORKLOAD}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, 'text/html; charset=utf-8'),
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Frame-Options': 'DENY'
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Orchestra deployment preview</title>
<p id="status">Opening restricted deployment preview…</p>
<iframe title="Deployment preview" sandbox="allow-scripts" referrerpolicy="no-referrer" width="100%" height="900" hidden></iframe>
<script nonce="${nonce}">
(async () => {
  const secret = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const status = document.getElementById('status');
  try {
    if (!/^[\\w-]{43}$/.test(secret)) throw Error();
    const r = await fetch(${JSON.stringify(CLAIM)}, { method: 'POST', body: secret, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, credentials: 'omit', redirect: 'error' });
    if (!r.ok) throw Error();
    const path = await r.text();
    if (!/^\\/__orchestra_workload\\/[\\w-]{43}\\/$/.test(path)) throw Error();
    const frame = document.querySelector('iframe');
    frame.src = path;
    frame.hidden = false;
    status.textContent = 'Restricted deployment preview · Access expires after 15 minutes. Reopen from Orchestra to renew.';
  } catch { status.textContent = 'Preview unavailable. Reopen it from Orchestra.'; }
})();
</script></html>`);
}

const types: Readonly<Record<string, readonly string[]>> = {
  iframe: ['text/html'],
  script: ['text/javascript', 'application/javascript'],
  style: ['text/css'],
  image: ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'],
  font: ['font/woff', 'font/woff2'],
  empty: ['application/json', 'text/plain']
};

async function proxy(res: http.ServerResponse, cfg: FixedPreviewConfig,
  target: Row, method: 'GET' | 'HEAD', expires: number, raw: string, upstreamPath: string, dest: string, cors: boolean) {
  const prefix = `${cfg.baseOrigin}${WORKLOAD}${raw}/`;
  const csp = `sandbox allow-scripts; frame-ancestors ${cfg.baseOrigin}; default-src 'none'; base-uri 'none'; form-action 'none'; ` +
    `script-src ${prefix}; style-src ${prefix} 'unsafe-inline'; img-src ${prefix}; font-src ${prefix}; connect-src ${prefix}; frame-src 'none'; worker-src 'none'`;
  const disconnect = new AbortController();
  const abort = () => disconnect.abort();
  const deadline = Math.min(expires, Date.now() + 60_000);
  if (res.destroyed) return;
  const lease = relays.start(target.id, () =>
    openFixedTransport(target.containerId, target.containerPort, method, upstreamPath, deadline, disconnect.signal));
  if (!lease) return sendText(res, 503, 'Fixed-host preview is busy. Try again shortly.');
  const upstream = lease.transport;
  const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
  const onClose = () => { if (!res.writableFinished) abort(); };
  res.once('close', onClose);
  try {
    touchDeploymentLastUsed(target);
    const incoming = await upstream.response();
    upstream.checkDeadline();
    const mime = incoming.contentType.split(';')[0].trim().toLowerCase();
    if (incoming.status !== 200 || !types[dest].includes(mime) || (incoming.encoding && incoming.encoding !== 'identity')) {
      return sendText(res, 502, 'Unsupported response in fixed-host preview.');
    }
    res.writeHead(200, {
      ...headers(csp, mime.startsWith('text/') || mime === 'application/javascript' ? `${mime}; charset=utf-8` : mime),
      ...(cors ? { 'Access-Control-Allow-Origin': 'null', 'Vary': 'Origin' } : {})
    });
    await pipeline(incoming.body, res, { signal: disconnect.signal });
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
    // Respond to HTTP failures without waiting for cleanup. If Docker cannot confirm exit or removal,
    // the slot deliberately remains charged (fail closed).
    void lease.close().catch(() => {});
  }
}

export async function handleFixedPreview(req: http.IncomingMessage, res: http.ServerResponse, cfg: FixedPreviewConfig) {
  try {
    const meta = metadata(req);
    if (!meta || meta.get('host') !== cfg.host) return sendText(res, 421, 'Unknown or ambiguous preview host.');
    if (meta.has('service-worker')) return sendText(res, 403, 'Service workers are not allowed.');
    const site = meta.get('sec-fetch-site');
    const mode = meta.get('sec-fetch-mode');
    const dest = meta.get('sec-fetch-dest');
    const origin = meta.get('origin');
    const url = req.url ?? '';
    if (url === OPEN && req.method === 'GET' && mode === 'navigate' && dest === 'document' && origin === undefined &&
        (site === 'none' || site === 'cross-site' || site === 'same-site' || site === 'same-origin')) return shell(res, cfg);
    if (url === CLAIM && req.method === 'POST') {
      if (origin !== cfg.baseOrigin || site !== 'same-origin' || mode !== 'cors' || dest !== 'empty' ||
          req.headers['content-type'] !== 'text/plain;charset=UTF-8') return sendText(res, 403, 'Preview claim refused.');
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 43) return sendText(res, 400, 'Invalid preview grant.');
      }
      const path = SECRET.test(body) ? claim(cfg, body) : undefined;
      if (!path) return sendText(res, 401, 'Unauthorized or expired.');
      return sendText(res, 200, path);
    }

    const q = url.indexOf('?');
    const pathname = q < 0 ? url : url.slice(0, q);
    const query = q < 0 ? '' : url.slice(q);
    const match = WORKLOAD_PATH.exec(pathname);
    if (!match || /(?:^|\/)\.{1,2}(?:\/|$)|\/\//.test(match[2]) || /[^\x21-\x7e]|[#\\]/.test(query)) {
      return sendText(res, 404, 'Unknown preview path.');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not supported.');
    const [, raw, path] = match;
    // No network document navigation initiated by the opaque app, no HTML in
    // subresources, and no document navigation from anywhere but the trusted shell.
    const frame = req.method === 'GET' && path === '/' && !query && mode === 'navigate' && dest === 'iframe' &&
      site === 'same-origin' && origin === undefined;
    const cors = mode === 'cors' && origin === 'null' && site === 'cross-site' &&
      (dest === 'empty' || dest === 'script' || dest === 'style' || dest === 'image' || dest === 'font');
    // Chromium may send Origin: null on a non-CORS stylesheet load. This
    // classification never emits CORS headers and still requires the capability.
    const asset = mode === 'no-cors' && (origin === undefined || origin === 'null') && site === 'cross-site' &&
      (dest === 'script' || dest === 'style' || dest === 'image');
    if (!dest || (!frame && !cors && !asset)) return sendText(res, 403, 'Unsupported preview request context.');
    const valid = validRecord(cfg, raw, 'fixed-access');
    if (!valid) return sendText(res, 401, 'Unauthorized or expired.');
    await proxy(res, cfg, valid.target, req.method, valid.g.expires, raw, path + query, dest, cors);
  } catch {
    if (!res.headersSent && !res.destroyed) sendText(res, 502, 'Preview unavailable.');
    else res.destroy();
  }
}

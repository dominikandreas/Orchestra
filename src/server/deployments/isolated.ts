import http from 'node:http';
import { tlsCertPath, tlsKeyPath } from '../env.js';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { all, get, put, token, hash, transaction, type Row } from '../store.js';
import { ISOLATED_PATH_PREFIX, cookieValues, crossOriginRequestBlocked, isServiceWorkerScriptRequest, isolatedCookieName, isolatedSessionCookie, isolatedWebSocketOriginValid, previewOriginConfig, resolvePreviewHost, type PreviewOriginConfig, type ResolvedPreviewHost } from '../preview-origin.js';
import { lastUsedSeenAt, stopDeployment, touchDeploymentLastUsed } from './lifecycle.js';
import { isAuthorizedForDeploymentUser, authorizeDeploymentRequest, sendOpenPageResponse, sendPlainError, handleClaimRequest } from './auth.js';
import { createDeploymentProxy, validDeploymentWebSocketOrigin } from './ingress.js';
type IsolatedConfig = Extract<PreviewOriginConfig, { mode: 'origin' }>;
type IsolatedHost = Extract<ResolvedPreviewHost, { kind: 'deployment' }>;
type DeploymentProxy = ReturnType<typeof createDeploymentProxy>;

/**
 * Session authorization for a deployment origin. Only the fresh-namespace cookie for
 * this exact label is considered; legacy relay_* cookies, Authorization headers and
 * grants bound to another host are never accepted.
 */
function authorizeIsolatedRequest(req: http.IncomingMessage, cfg: IsolatedConfig, h: IsolatedHost): Row | null {
  const secrets = cookieValues(req.headers.cookie, isolatedCookieName(h.label, cfg.secure));
  if (!secrets.length) return null;
  const p = get('deployments', h.id);
  if (!p || p.status !== 'running') return null;
  const grants = all('previewGrants');
  const now = Date.now();
  for (const secret of secrets) {
    const digest = hash(secret);
    const g = grants.find(g =>
      g.hash === digest &&
      g.claimed === true &&
      g.host === h.host &&
      (g.deploymentId || g.previewId) === h.id &&
      g.expires > now
    );
    if (g && isAuthorizedForDeploymentUser(get('users', g.userId), p)) {
      touchDeploymentLastUsed(p);
      return p;
    }
  }
  return null;
}

/** One-time claim of a host-bound link grant; returns the Set-Cookie value or null. */
function claimIsolatedGrant(cfg: IsolatedConfig, h: IsolatedHost, rawToken: string): string[] | null {
  if (!rawToken) return null;
  const secret = transaction(() => {
    const g = all('previewGrants').find(g =>
      (g.deploymentId || g.previewId) === h.id &&
      g.host === h.host &&
      g.hash === hash(rawToken) &&
      g.expires > Date.now() &&
      !g.claimed
    );
    if (!g) return null;
    const p = get('deployments', h.id);
    if (!p || p.status !== 'running' || !isAuthorizedForDeploymentUser(get('users', g.userId), p)) return null;
    const sessionSecret = token();
    put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
    return sessionSecret;
  });
  return secret ? [isolatedSessionCookie(h.label, secret, cfg.secure)] : null;
}

function sendIsolatedError(res: http.ServerResponse, statusCode: number, message: string, extra: Record<string, string> = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(message);
}

async function handleIsolatedRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  proxy: DeploymentProxy,
  cfg: IsolatedConfig
) {
  const h = resolvePreviewHost(req.headers.host, cfg);
  if (h.kind === 'base') {
    // The bare base host serves nothing. If it used to be a shared preview origin,
    // ask browsers to drop cookies/storage/service workers left behind there.
    sendIsolatedError(res, 421, 'No deployment is served from this host.', { 'Clear-Site-Data': '"cookies", "storage"' });
    return;
  }
  if (h.kind !== 'deployment') {
    sendIsolatedError(res, 421, 'Unknown preview host.');
    return;
  }
  if (isServiceWorkerScriptRequest(req)) {
    sendIsolatedError(res, 403, 'Service workers are not allowed');
    return;
  }
  if (!get('deployments', h.id)) {
    sendIsolatedError(res, 404, 'Deployment not found');
    return;
  }
  const pathname = (req.url || '/').split(/[?#]/)[0];

  if (pathname === ISOLATED_PATH_PREFIX || pathname.startsWith(`${ISOLATED_PATH_PREFIX}/`)) {
    if (pathname === `${ISOLATED_PATH_PREFIX}/open` && (req.method === 'GET' || req.method === 'HEAD')) {
      sendOpenPageResponse(res, {
        kind: 'preview',
        paths: { claim: `${ISOLATED_PATH_PREFIX}/claim`, target: '/' }
      });
      return;
    }
    if (pathname === `${ISOLATED_PATH_PREFIX}/claim` && req.method === 'POST') {
      // The claim must come from this very origin's own open page.
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      if ((origin !== undefined && origin !== h.origin) || (site !== undefined && site !== 'same-origin')) {
        sendIsolatedError(res, 403, 'Cross-origin claim refused');
        return;
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 512) {
          sendIsolatedError(res, 400, 'Request too large');
          return;
        }
      }
      const cookies = claimIsolatedGrant(cfg, h, body.trim());
      if (!cookies) {
        sendIsolatedError(res, 401, 'Unauthorized or expired');
        return;
      }
      res.setHeader('Set-Cookie', cookies);
      sendIsolatedError(res, 200, 'ok');
      return;
    }
    sendIsolatedError(res, 404, 'Not found');
    return;
  }

  const blocked = crossOriginRequestBlocked(req, h.origin);
  if (blocked) {
    sendIsolatedError(res, 403, blocked);
    return;
  }
  const p = authorizeIsolatedRequest(req, cfg, h);
  if (!p) {
    sendIsolatedError(res, 401, 'Open this deployment from the link generated by Orchestra.');
    return;
  }
  proxy.web(req, res, p.port, { isSecure: cfg.secure, isolated: true });
}

function handleIsolatedUpgrade(
  req: http.IncomingMessage,
  socket: any,
  head: Buffer,
  proxy: DeploymentProxy,
  cfg: IsolatedConfig
) {
  const h = resolvePreviewHost(req.headers.host, cfg);
  if (h.kind !== 'deployment' || !isolatedWebSocketOriginValid(req, h.origin)) { socket.destroy(); return; }
  const pathname = (req.url || '/').split(/[?#]/)[0];
  if (pathname === ISOLATED_PATH_PREFIX || pathname.startsWith(`${ISOLATED_PATH_PREFIX}/`)) { socket.destroy(); return; }
  const p = authorizeIsolatedRequest(req, cfg, h);
  if (!p) { socket.destroy(); return; }
  proxy.ws(req, socket, head, p.port, { isSecure: cfg.secure, isolated: true });
}

export function serveDeployments(host: string) {
  const proxy = createDeploymentProxy();

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const iso = previewOriginConfig();
    if (iso.mode === 'invalid') {
      sendPlainError(res, 503, iso.error);
      return;
    }
    if (iso.mode === 'origin') {
      await handleIsolatedRequest(req, res, proxy, iso);
      return;
    }
    res.setHeader('Referrer-Policy', 'no-referrer');
    const isSecure = Boolean(tlsCertPath() || req.headers['x-forwarded-proto'] === 'https');
    const reqPath = (req.url || '/').split('?')[0];

    if (reqPath === '/open') {
      sendOpenPageResponse(res, { kind: 'deployment' });
      return;
    }
    if (reqPath === '/claim' && req.method === 'POST') {
      await handleClaimRequest(req, res, undefined, isSecure);
      return;
    }
    const p = authorizeDeploymentRequest(req);
    if (!p) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Open this deployment from Orchestra.');
      return;
    }
    proxy.web(req, res, p.port, { isSecure });
  };

  const tlsCert = tlsCertPath();
  const server = tlsCert
    ? https.createServer({ cert: readFileSync(tlsCert), key: readFileSync(tlsKeyPath()!) }, handler)
    : http.createServer(handler);

  server.on('upgrade', (req, socket, head) => {
    const iso = previewOriginConfig();
    if (iso.mode === 'invalid') { socket.destroy(); return; }
    if (iso.mode === 'origin') { handleIsolatedUpgrade(req, socket, head, proxy, iso); return; }
    if (!validDeploymentWebSocketOrigin(req, true)) { socket.destroy(); return; }
    const p = authorizeDeploymentRequest(req);
    if (!p) {
      socket.destroy();
      return;
    }
    const isSecure = Boolean(tlsCertPath() || req.headers['x-forwarded-proto'] === 'https');
    proxy.ws(req, socket, head, p.port, { isSecure });
  });

  server.listen(Number(process.env.ORCHESTRA_PREVIEW_PORT || process.env.RELAY_PREVIEW_PORT || 4311), host);

  const timer = setInterval(() => {
    for (const p of all('deployments')) {
      if (p.status !== 'running') continue;
      const timeout = p.lifetimeMinutes !== undefined ? p.lifetimeMinutes : 30;
      const effectiveLastUsed = lastUsedSeenAt.get(p.id) ?? (typeof p.lastUsed === 'number' ? p.lastUsed : undefined);
      // timeout <= 0 means infinite lifetime / never auto-stop
      if (timeout > 0 && effectiveLastUsed !== undefined && effectiveLastUsed < Date.now() - timeout * 60000) {
        void stopDeployment(p.id);
      }
    }
  }, 60000);
  timer.unref();

  server.on('close', () => {
    clearInterval(timer);
    proxy.close();
  });

  return server;
}

// Migrated to the data-migration registry; re-exported for existing callers.

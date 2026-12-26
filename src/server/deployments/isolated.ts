import http from 'node:http';
import type { Duplex } from 'node:stream';
import { PREVIEW_ORIGIN_REQUIRED, effectivePreviewConfig } from '../deployment-preview-settings.js';
import { previewListenerPort, tlsCertPath, tlsKeyPath } from '../env.js';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { touchConsoleLastUsed } from '../consoles.js';
import { all, get, put, token, hash, transaction, type Row } from '../store.js';
import {
  ISOLATED_PATH_PREFIX,
  cookieValues,
  crossOriginRequestBlocked,
  isServiceWorkerScriptRequest,
  isolatedCookieName,
  isolatedSessionCookie,
  isolatedWebSocketOriginValid,
  resolvePreviewHost,
  type NamedPreviewTarget,
  type PreviewOriginConfig,
  type ResolvedPreviewHost
} from '../preview-origin.js';
import { lastUsedSeenAt, stopDeployment, touchDeploymentLastUsed } from './lifecycle.js';
import {
  isAuthorizedForConsoleUser,
  isAuthorizedForDeploymentUser,
  sendOpenPageResponse
} from './auth.js';
import { createDeploymentProxy } from './proxy.js';
import { handleFixedPreview } from './fixed.js';

type IsolatedConfig = Extract<PreviewOriginConfig, { mode: 'origin' }>;
type IsolatedHost = Extract<ResolvedPreviewHost, { kind: 'deployment' | 'console' }>;
type DeploymentProxy = ReturnType<typeof createDeploymentProxy>;

function resolveNamedTarget(label: string): NamedPreviewTarget | undefined {
  const dep = all('deployments').find((d) => d.previewSubdomain === label);
  if (dep) return { kind: 'deployment', id: dep.id };
  const con = all('consoles').find((c) => c.previewSubdomain === label);
  if (con) return { kind: 'console', id: con.id };
  return undefined;
}

function isCanonicalHostForRecord(h: IsolatedHost, record: Row): boolean {
  if (h.isUuidLabel) return !record.previewSubdomain;
  return record.previewSubdomain === h.label;
}

/**
 * Session authorization for a deployment or console origin. Only the fresh-namespace cookie
 * for this exact label is considered; legacy relay_* cookies, Authorization headers and
 * grants bound to another host or target kind are never accepted.
 */
function authorizeIsolatedRequest(req: http.IncomingMessage, cfg: IsolatedConfig, h: IsolatedHost): Row | null {
  const secrets = cookieValues(req.headers.cookie, isolatedCookieName(h.label, cfg.secure));
  if (!secrets.length) return null;

  if (h.kind === 'console') {
    const c = get('consoles', h.id);
    if (!c || c.status !== 'running' || typeof c.port !== 'number' || c.port <= 0 || !isCanonicalHostForRecord(h, c)) return null;
    const grants = all('previewGrants');
    const now = Date.now();
    for (const secret of secrets) {
      const digest = hash(secret);
      const g = grants.find(
        (grant) =>
          grant.hash === digest &&
          grant.claimed === true &&
          grant.host === h.host &&
          grant.consoleId === h.id &&
          !grant.deploymentId &&
          !grant.previewId &&
          grant.expires > now
      );
      if (g && isAuthorizedForConsoleUser(get('users', g.userId), c)) {
        touchConsoleLastUsed(c);
        return c;
      }
    }
    return null;
  }

  const p = get('deployments', h.id);
  if (!p || p.status !== 'running' || !isCanonicalHostForRecord(h, p)) return null;
  const grants = all('previewGrants');
  const now = Date.now();
  for (const secret of secrets) {
    const digest = hash(secret);
    const g = grants.find(
      (grant) =>
        grant.hash === digest &&
        grant.claimed === true &&
        grant.host === h.host &&
        (grant.deploymentId || grant.previewId) === h.id &&
        !grant.consoleId &&
        grant.expires > now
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
    if (h.kind === 'console') {
      const g = all('previewGrants').find(
        (grant) =>
          grant.consoleId === h.id &&
          !grant.deploymentId &&
          !grant.previewId &&
          grant.host === h.host &&
          grant.hash === hash(rawToken) &&
          grant.expires > Date.now() &&
          !grant.claimed
      );
      if (!g) return null;
      const c = get('consoles', h.id);
      if (
        !c ||
        c.status !== 'running' ||
        typeof c.port !== 'number' ||
        c.port <= 0 ||
        !isCanonicalHostForRecord(h, c) ||
        !isAuthorizedForConsoleUser(get('users', g.userId), c)
      ) {
        return null;
      }
      const sessionSecret = token();
      put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
      return sessionSecret;
    }

    const g = all('previewGrants').find(
      (grant) =>
        (grant.deploymentId || grant.previewId) === h.id &&
        !grant.consoleId &&
        grant.host === h.host &&
        grant.hash === hash(rawToken) &&
        grant.expires > Date.now() &&
        !grant.claimed
    );
    if (!g) return null;
    const p = get('deployments', h.id);
    if (!p || p.status !== 'running' || !isCanonicalHostForRecord(h, p) || !isAuthorizedForDeploymentUser(get('users', g.userId), p)) return null;
    const sessionSecret = token();
    put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
    return sessionSecret;
  });
  return secret ? [isolatedSessionCookie(h.label, secret, cfg.secure)] : null;
}

function sendIsolatedError(res: http.ServerResponse, statusCode: number, message: string) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store'
  });
  res.end(message);
}

async function handleIsolatedRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  proxy: DeploymentProxy,
  cfg: IsolatedConfig
) {
  const h = resolvePreviewHost(req.headers.host, cfg, resolveNamedTarget);
  if (h.kind === 'base') {
    sendIsolatedError(res, 421, 'No deployment is served from this host.');
    return;
  }
  if (h.kind !== 'deployment' && h.kind !== 'console') {
    sendIsolatedError(res, 421, 'Unknown preview host.');
    return;
  }
  if (isServiceWorkerScriptRequest(req)) {
    sendIsolatedError(res, 403, 'Service workers are not allowed');
    return;
  }
  const existing = get(h.kind === 'console' ? 'consoles' : 'deployments', h.id);
  if (!existing) {
    sendIsolatedError(res, 404, h.kind === 'console' ? 'Console not found' : 'Deployment not found');
    return;
  }
  if (!isCanonicalHostForRecord(h, existing)) {
    sendIsolatedError(res, 421, 'This preview must be accessed from its configured named origin.');
    return;
  }
  // http-proxy collapses repeated slashes before forwarding.
  const pathname = (req.url || '/').split(/[?#]/)[0].replace(/^\/+/, '/');

  if (pathname === ISOLATED_PATH_PREFIX || pathname.startsWith(`${ISOLATED_PATH_PREFIX}/`)) {
    if (pathname === `${ISOLATED_PATH_PREFIX}/open` && (req.method === 'GET' || req.method === 'HEAD')) {
      sendOpenPageResponse(res, h.kind);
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

  // Public apps own their HTTP CSRF/CORS policy. Never bypass checks for the
  // claim endpoint above, consoles, or private deployments.
  if (h.kind === 'deployment' && existing.publicAccess === true) {
    if (existing.status !== 'running') {
      sendIsolatedError(res, 503, 'Deployment is not running');
      return;
    }
    touchDeploymentLastUsed(existing);
    proxy.web(req, res, existing.port, cfg.secure, new URL(h.origin).hostname);
    return;
  }
  const blocked = crossOriginRequestBlocked(req, h.origin);
  if (blocked) {
    sendIsolatedError(res, 403, blocked);
    return;
  }
  const target = authorizeIsolatedRequest(req, cfg, h);
  if (!target) {
    sendIsolatedError(
      res,
      401,
      h.kind === 'console'
        ? 'Open this console from the link generated by Orchestra.'
        : 'Open this deployment from the link generated by Orchestra.'
    );
    return;
  }
  proxy.web(req, res, target.port, cfg.secure);
}

function handleIsolatedUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  proxy: DeploymentProxy,
  cfg: IsolatedConfig
) {
  const h = resolvePreviewHost(req.headers.host, cfg, resolveNamedTarget);
  if ((h.kind !== 'deployment' && h.kind !== 'console') || isServiceWorkerScriptRequest(req)) {
    socket.destroy();
    return;
  }
  // http-proxy collapses repeated slashes before forwarding.
  const pathname = (req.url || '/').split(/[?#]/)[0].replace(/^\/+/, '/');
  if (pathname === ISOLATED_PATH_PREFIX || pathname.startsWith(`${ISOLATED_PATH_PREFIX}/`)) {
    socket.destroy();
    return;
  }
  const deployment = h.kind === 'deployment' ? get('deployments', h.id) : undefined;
  const ownOrigin = isolatedWebSocketOriginValid(req, h.origin);
  if (deployment?.publicAccess === true) {
    // Non-browser clients can omit Origin. Browsers must still be same-origin.
    if (deployment.status !== 'running' || !isCanonicalHostForRecord(h, deployment) ||
        (req.headers.origin !== undefined && !ownOrigin)) {
      socket.destroy();
      return;
    }
    touchDeploymentLastUsed(deployment);
    proxy.ws(req, socket, head, deployment.port, cfg.secure, new URL(h.origin).hostname);
    return;
  }
  const target = ownOrigin && authorizeIsolatedRequest(req, cfg, h);
  if (!target) {
    socket.destroy();
    return;
  }
  proxy.ws(req, socket, head, target.port, cfg.secure);
}

export function serveDeployments(host: string) {
  const proxy = createDeploymentProxy();

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const iso = effectivePreviewConfig();
    if (iso.mode === 'fixed') return handleFixedPreview(req, res, iso);
    if (iso.mode !== 'origin') {
      sendIsolatedError(res, 503, iso.mode === 'invalid' ? iso.error : PREVIEW_ORIGIN_REQUIRED);
      return;
    }
    await handleIsolatedRequest(req, res, proxy, iso);
  };

  const tlsCert = tlsCertPath();
  const server = tlsCert
    ? https.createServer({ cert: readFileSync(tlsCert), key: readFileSync(tlsKeyPath()!) }, handler)
    : http.createServer(handler);

  server.on('upgrade', (req, socket, head) => {
    const iso = effectivePreviewConfig();
    if (iso.mode !== 'origin') {
      socket.destroy();
      return;
    }
    handleIsolatedUpgrade(req, socket, head, proxy, iso);
  });

  server.listen(previewListenerPort(), host);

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

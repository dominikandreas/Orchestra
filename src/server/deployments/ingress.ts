import http from 'node:http';
import { effectivePreviewConfig } from '../deployment-preview-settings.js';
import { tlsCertPath } from '../env.js';
import httpProxy from 'http-proxy';
import { isServiceWorkerScriptRequest } from '../preview-origin.js';
import { UUID_REGEX, getPreviewOriginUrl, SAME_ORIGIN_BLOCKED_MESSAGE, SAME_ORIGIN_RETIRED_MESSAGE } from './lifecycle.js';
import {
  authorizeConsoleRequest,
  authorizeDeployment,
  claimGrant,
  handleClaimRequest,
  parseCookies,
  sendOpenPageResponse,
  sendPlainError,
  stripOrchestraCookies
} from './auth.js';

export function createDeploymentProxy() {
  const proxy = httpProxy.createProxyServer({ ws: true });
  // Requests proxied for a per-deployment origin (scripts allowed; own origin only).
  const isolatedRequests = new WeakSet<http.IncomingMessage>();
  proxy.on('proxyRes', (response, req) => {
    // Upstream applications may never set cookies (cookie tossing across sibling
    // origins), widen service worker scope, or clear another origin's site data.
    delete response.headers['set-cookie'];
    delete response.headers['service-worker-allowed'];
    delete response.headers['clear-site-data'];
    if (isolatedRequests.has(req)) {
      // Per-deployment origin: the application keeps its own CSP and may run scripts.
      // Default to refusing cross-origin no-cors embedding of its resources.
      if (!response.headers['cross-origin-resource-policy']) response.headers['cross-origin-resource-policy'] = 'same-origin';
      return;
    }
    // Deployments share an origin and grant cookies. Until per-deployment origins
    // exist, render responses as inert, opaque-origin documents. An upstream
    // must not be able to relax this policy. This intentionally disables apps.
    response.headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
    response.headers['x-content-type-options'] = 'nosniff';
  });
  proxy.on('error', (_err, _req, res: any) => {
    if (res && res.writeHead && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Deployment is not available');
    } else if (res && res.destroy) {
      res.destroy();
    }
  });

  const prepareHeaders = (
    req: http.IncomingMessage,
    options?: { isSecure?: boolean; forwardedPrefix?: string; isolated?: boolean }
  ) => {
    delete req.headers.authorization;
    const cleanCookies = stripOrchestraCookies(req.headers.cookie);
    if (cleanCookies) req.headers.cookie = cleanCookies;
    else delete req.headers.cookie;
    if (req.headers.host) req.headers['x-forwarded-host'] = req.headers.host;
    if (options?.isSecure !== undefined) {
      req.headers['x-forwarded-proto'] = options.isSecure ? 'https' : 'http';
    }
    if (options?.forwardedPrefix) {
      req.headers['x-forwarded-prefix'] = options.forwardedPrefix;
    }
  };

  return {
    web(
      req: http.IncomingMessage,
      res: http.ServerResponse,
      port: number,
      options?: { isSecure?: boolean; forwardedPrefix?: string; isolated?: boolean }
    ) {
      if (isServiceWorkerScriptRequest(req)) {
        sendPlainError(res, 403, 'Service workers are not allowed');
        return;
      }
      if (options?.isolated) isolatedRequests.add(req);
      prepareHeaders(req, options);
      proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
    },
    ws(
      req: http.IncomingMessage,
      socket: any,
      head: Buffer,
      port: number,
      options?: { isSecure?: boolean; forwardedPrefix?: string; isolated?: boolean }
    ) {
      prepareHeaders(req, options);
      proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
    },
    close() {
      proxy.close();
    }
  };
}

const ORCHESTRA_DASHBOARD_PAGES = new Set([
  '',
  '/',
  '/overview',
  '/work',
  '/jobs',
  '/previews',
  '/consoles',
  '/home',
  '/chat',
  '/project',
  '/projects',
  '/sessions',
  '/changes',
  '/automations',
  '/agents',
  '/deployments',
  '/external-deployments',
  '/repositories',
  '/settings',
  '/onboarding'
]);

function isOrchestraDashboardPath(pathname: string): boolean {
  const clean = pathname.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  if (ORCHESTRA_DASHBOARD_PAGES.has(clean)) return true;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length > 0 && ORCHESTRA_DASHBOARD_PAGES.has('/' + segments[0])) {
    return true;
  }
  return false;
}

function getRefererPath(req: http.IncomingMessage): string {
  try {
    const referer = new URL(req.headers.referer || '');
    if (!validRequestOrigin(req, referer.origin, false)) return '';
    return referer.pathname;
  } catch {
    return '';
  }
}

// Browsers send Origin on WebSocket upgrades. Never use a client-supplied Host
// as the authority for remote installations: it is not an authentication signal.
export function validDeploymentWebSocketOrigin(req: http.IncomingMessage, isolated: boolean, sharedUrl = isolated ? getPreviewOriginUrl() : undefined): boolean {
  const origin = req.headers.origin;
  if (!origin || Array.isArray(origin)) return false;
  return validRequestOrigin(req, origin, isolated, sharedUrl);
}

function validRequestOrigin(req: http.IncomingMessage, origin: string, isolated: boolean, sharedUrl?: string): boolean {
  const configured = isolated ? sharedUrl : (process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL);
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
    if (configured) return parsed.origin === new URL(configured).origin;
    // Without a configured public origin, accept only literal loopback hosts.
    const host = req.headers.host || '';
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
    const scheme = tlsCertPath() ? 'https:' : 'http:';
    const expected = new URL(`${scheme}//${host}`);
    return parsed.origin === expected.origin;
  } catch {
    return false;
  }
}

export function registerDeploymentIngress(app: any) {
  const proxy = createDeploymentProxy();

  app.addHook('onRequest', async (req: any, reply: any) => {
    const rawReq: http.IncomingMessage = req.raw;
    const rawRes: http.ServerResponse = reply.raw;
    const url = req.url || rawReq.url || '/';
    const isSecure = Boolean(tlsCertPath() || req.headers['x-forwarded-proto'] === 'https');

    const match = url.match(/^\/(deployment|preview|console)\/([^/?#]+)(?:([/?#].*)|$)/);
    if (match) {
      const kindPrefix = match[1] as 'deployment' | 'preview' | 'console';
      const targetId = match[2];
      const rest = match[3] || '';
      const prefix = `/${kindPrefix}`;
      const expectedKind = kindPrefix === 'console' ? 'console' : 'deployment';

      if (!UUID_REGEX.test(targetId)) {
        reply.hijack();
        sendPlainError(rawRes, 400, expectedKind === 'console' ? 'Invalid console ID' : 'Invalid deployment ID');
        return;
      }

      // A configured or invalid preview base retires dashboard-origin proxying.
      const cfg = effectivePreviewConfig();
      if (cfg.mode !== 'legacy') {
        reply.hijack();
        sendPlainError(rawRes, 403, SAME_ORIGIN_RETIRED_MESSAGE);
        return;
      }
      if (!cfg.sameOriginAllowed) {
        reply.hijack();
        sendPlainError(rawRes, 403, SAME_ORIGIN_BLOCKED_MESSAGE);
        return;
      }

      if (rest === '/open' || rest.startsWith('/open?')) {
        reply.hijack();
        sendOpenPageResponse(rawRes, {
          deploymentId: targetId,
          kind: kindPrefix
        });
        return;
      }

      if (rest === '/claim' && req.method === 'POST') {
        reply.hijack();
        await handleClaimRequest(rawReq, rawRes, targetId, isSecure, expectedKind);
        return;
      }

      const qIdx = url.indexOf('?');
      if (qIdx !== -1) {
        const params = new URLSearchParams(url.slice(qIdx + 1));
        const directToken = params.get('token') || params.get('grant');
        if (directToken) {
          const cookies = claimGrant(targetId, directToken, isSecure, expectedKind);
          if (cookies) {
            params.delete('token');
            params.delete('grant');
            const rem = params.toString();
            const clean = `${prefix}/${targetId}/${rem ? `?${rem}` : ''}`;
            reply.hijack();
            rawRes.setHeader('Set-Cookie', cookies);
            rawRes.writeHead(302, { Location: clean });
            rawRes.end();
            return;
          }
        }
      }

      if (!rest) {
        reply.hijack();
        rawRes.writeHead(302, { Location: `${prefix}/${targetId}/` });
        rawRes.end();
        return;
      }

      const p = expectedKind === 'console' ? authorizeConsoleRequest(rawReq, targetId) : authorizeDeployment(rawReq, targetId);
      if (!p) {
        reply.hijack();
        rawRes.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        rawRes.end(
          `<title>Unauthorized</title><p style="font-family:sans-serif;padding:24px;color:#c9d1d9;background:#0d1117">Access denied. Open this ${expectedKind} from the Orchestra dashboard.</p>`
        );
        return;
      }

      reply.hijack();
      let targetPath = rest.startsWith('/') ? rest : `/${rest}`;
      if (targetPath.startsWith('?')) targetPath = '/' + targetPath;
      if (!targetPath) targetPath = '/';
      rawReq.url = targetPath;
      proxy.web(rawReq, rawRes, p.port, {
        isSecure,
        forwardedPrefix: `${prefix}/${targetId}`
      });
      return;
    }

    if (!url.startsWith('/api/')) {
      const refPath = getRefererPath(rawReq);
      const refMatch = refPath.match(/\/(deployment|preview|console)\/([^/?#]+)/);
      const cookies = parseCookies(rawReq.headers.cookie);

      let targetKind: 'deployment' | 'console' = 'deployment';
      let targetId: string | undefined;
      if (refMatch) {
        targetKind = refMatch[1] === 'console' ? 'console' : 'deployment';
        targetId = refMatch[2];
      } else if (cookies['relay_active_console']) {
        targetKind = 'console';
        targetId = cookies['relay_active_console'];
      } else {
        targetId = cookies['relay_active_deployment'] || cookies['relay_active_preview'];
      }

      if (targetId && UUID_REGEX.test(targetId)) {
        const isOrchestraDashboard = isOrchestraDashboardPath(url);
        const refIsOrchestraDashboard = refPath ? isOrchestraDashboardPath(refPath) : false;
        const isOrchestraAsset = url.startsWith('/assets/') && (refIsOrchestraDashboard || !refPath);

        const cfg = effectivePreviewConfig();
        if (cfg.mode === 'legacy' && !isOrchestraDashboard && !isOrchestraAsset) {
          const authFn = () => (targetKind === 'console' ? authorizeConsoleRequest(rawReq, targetId) : authorizeDeployment(rawReq, targetId));
          if (!cfg.sameOriginAllowed) {
            if (refMatch || authFn()) {
              reply.hijack();
              sendPlainError(rawRes, 403, SAME_ORIGIN_BLOCKED_MESSAGE);
              return;
            }
            return;
          }
          const p = authFn();
          if (p) {
            reply.hijack();
            proxy.web(rawReq, rawRes, p.port, { isSecure });
            return;
          }
        }
      }
    }
  });

  if (app.server) {
    app.server.on('upgrade', (req: http.IncomingMessage, socket: any, head: Buffer) => {
      const reqPathname = (req.url || '/').split('?')[0];
      if (/^\/api\/(?:consoles|deployments|previews)\/[^/?#]+\/terminal$/.test(reqPathname)) {
        return;
      }
      const cfg = effectivePreviewConfig();
      if (cfg.mode !== 'legacy') {
        socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${SAME_ORIGIN_RETIRED_MESSAGE}\n`);
        socket.destroy();
        return;
      }
      if (!cfg.sameOriginAllowed) {
        socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${SAME_ORIGIN_BLOCKED_MESSAGE}\n`);
        socket.destroy();
        return;
      }
      if (!validDeploymentWebSocketOrigin(req, false)) {
        socket.destroy();
        return;
      }
      let targetKind: 'deployment' | 'console' = 'deployment';
      let targetId: string | undefined;
      const match = req.url?.match(/^\/(deployment|preview|console)\/([^/?#]+)(?:[/?#]|$)/);
      if (match) {
        const kindPrefix = match[1];
        targetKind = kindPrefix === 'console' ? 'console' : 'deployment';
        targetId = match[2];
        const prefix = `/${kindPrefix}`;
        req.url = req.url!.slice(`${prefix}/${targetId}`.length) || '/';
      } else {
        const refMatch = getRefererPath(req).match(/\/(deployment|preview|console)\/([^/?#]+)/);
        if (refMatch) {
          targetKind = refMatch[1] === 'console' ? 'console' : 'deployment';
          targetId = refMatch[2];
        } else {
          const cookies = parseCookies(req.headers.cookie);
          if (cookies['relay_active_console']) {
            targetKind = 'console';
            targetId = cookies['relay_active_console'];
          } else {
            targetId = cookies['relay_active_deployment'] || cookies['relay_active_preview'];
          }
        }
      }
      if (!targetId || !UUID_REGEX.test(targetId)) {
        socket.destroy();
        return;
      }
      const p = targetKind === 'console' ? authorizeConsoleRequest(req, targetId) : authorizeDeployment(req, targetId);
      if (!p) {
        socket.destroy();
        return;
      }
      const isSecure = Boolean(tlsCertPath() || req.headers['x-forwarded-proto'] === 'https');
      proxy.ws(req, socket, head, p.port, { isSecure });
    });
  }

  app.addHook('onClose', async () => {
    proxy.close();
  });
}

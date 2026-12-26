import type http from 'node:http';
import type { Duplex } from 'node:stream';
import httpProxy from 'http-proxy';
import { sanitizePublicSetCookieHeaders, stripOrchestraCookies } from './auth.js';

export function createDeploymentProxy() {
  const proxy = httpProxy.createProxyServer({ ws: true });
  // Only public origin-mode requests carry a validated, port-free hostname.
  const publicHosts = new WeakMap<http.IncomingMessage, string>();
  function sanitize(response: http.IncomingMessage, req: http.IncomingMessage) {
    const hostname = publicHosts.get(req);
    const cookies = hostname ? sanitizePublicSetCookieHeaders(response.headers['set-cookie'], hostname) : undefined;
    if (cookies?.length) response.headers['set-cookie'] = cookies;
    else delete response.headers['set-cookie'];
    delete response.headers['service-worker-allowed'];
    delete response.headers['clear-site-data'];
  }
  proxy.on('proxyRes', (response, req) => {
    sanitize(response, req);
    response.headers['cross-origin-resource-policy'] ??= publicHosts.has(req) ? 'cross-origin' : 'same-origin';
  });
  // http-proxy writes WS handshake headers directly, without emitting proxyRes.
  proxy.on('proxyReqWs', (request, req) => {
    request.on('upgrade', response => sanitize(response, req));
    request.on('response', response => sanitize(response, req));
  });
  proxy.on('error', (_err, _req, res) => {
    if (res && 'writeHead' in res && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Deployment is not available');
    } else {
      res?.destroy();
    }
  });

  function prepareHeaders(req: http.IncomingMessage, secure: boolean, publicHostname?: string) {
    // Only public app endpoints receive client API credentials. Orchestra
    // never authenticates these requests and its cookies are always removed.
    if (publicHostname) publicHosts.set(req, publicHostname);
    else delete req.headers.authorization;
    const cleanCookies = stripOrchestraCookies(req.headers.cookie);
    if (cleanCookies) req.headers.cookie = cleanCookies;
    else delete req.headers.cookie;
    req.headers['x-forwarded-host'] = req.headers.host;
    req.headers['x-forwarded-proto'] = secure ? 'https' : 'http';
  }

  return {
    web(req: http.IncomingMessage, res: http.ServerResponse, port: number, secure: boolean, publicHostname?: string) {
      prepareHeaders(req, secure, publicHostname);
      proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
    },
    ws(req: http.IncomingMessage, socket: Duplex, head: Buffer, port: number, secure: boolean, publicHostname?: string) {
      prepareHeaders(req, secure, publicHostname);
      proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
    },
    close() {
      proxy.close();
    }
  };
}

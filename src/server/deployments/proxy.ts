import type http from 'node:http';
import type { Duplex } from 'node:stream';
import httpProxy from 'http-proxy';
import { stripOrchestraCookies } from './auth.js';

export function createDeploymentProxy() {
  const proxy = httpProxy.createProxyServer({ ws: true });
  proxy.on('proxyRes', (response) => {
    // Upstreams may not set cookies, widen service worker scope, or clear site data.
    delete response.headers['set-cookie'];
    delete response.headers['service-worker-allowed'];
    delete response.headers['clear-site-data'];
    response.headers['cross-origin-resource-policy'] ??= 'same-origin';
  });
  proxy.on('error', (_err, _req, res) => {
    if (res && 'writeHead' in res && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Deployment is not available');
    } else {
      res?.destroy();
    }
  });

  function prepareHeaders(req: http.IncomingMessage, secure: boolean) {
    delete req.headers.authorization;
    const cleanCookies = stripOrchestraCookies(req.headers.cookie);
    if (cleanCookies) req.headers.cookie = cleanCookies;
    else delete req.headers.cookie;
    req.headers['x-forwarded-host'] = req.headers.host;
    req.headers['x-forwarded-proto'] = secure ? 'https' : 'http';
  }

  return {
    web(req: http.IncomingMessage, res: http.ServerResponse, port: number, secure: boolean) {
      prepareHeaders(req, secure);
      proxy.web(req, res, { target: `http://127.0.0.1:${port}` });
    },
    ws(req: http.IncomingMessage, socket: Duplex, head: Buffer, port: number, secure: boolean) {
      prepareHeaders(req, secure);
      proxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
    },
    close() {
      proxy.close();
    }
  };
}

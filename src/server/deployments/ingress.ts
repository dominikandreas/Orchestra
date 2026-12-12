import type { FastifyInstance } from 'fastify';
import { TERMINAL_WS_PATH_RE } from '../terminal-path.js';
import { sendPlainError } from './auth.js';

const DASHBOARD_PREVIEW_RETIRED = 'Dashboard-origin deployment proxying is retired. Open previews from Orchestra using Settings → Deployment Previews.';

/** Retire old dashboard preview URLs without intercepting the dashboard's terminal API. */
export function registerDeploymentIngress(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    if (!/^\/(?:deployment|preview|console)\/[^/?#]+/.test(req.url)) return;
    reply.hijack();
    sendPlainError(reply.raw, 403, DASHBOARD_PREVIEW_RETIRED);
  });

  app.server.on('upgrade', (req, socket) => {
    if (TERMINAL_WS_PATH_RE.test((req.url || '/').split('?')[0])) return;
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${DASHBOARD_PREVIEW_RETIRED}\n`);
  });
}

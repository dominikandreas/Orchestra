import { registerFindingRoutes } from './routes/findings.js';
import { registerMcpRoutes } from './routes/mcp.js';
import Fastify, { type FastifyReply } from 'fastify';
import { tlsCertPath, tlsKeyPath } from './env.js';
import fastifyStatic from '@fastify/static';
import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { z } from 'zod';
import { registerChangePipelineRoutes } from './change-pipeline.js';
import { registerDeploymentIngress } from './deployments.js';
import { registerPlannedChangeRoutes } from './planned-change.js';
import { registerProjectConversationRoutes } from './project-conversation.js';
import { registerAccessRoutes } from './routes/access.js';
import { registerChangeRoutes } from './routes/changes.js';
import { createAppContext } from './routes/context.js';
import { registerCoreRoutes } from './routes/core.js';
import { registerConsoleRoutes } from './routes/consoles.js';
import { registerDeploymentRoutes } from './routes/deployments.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerRepoRoutes } from './routes/repos.js';
import { registerProjectSetupRoutes } from './routes/setup.js';
import { registerSelfRoutes } from './routes/self.js';
import { registerUpdateRoutes } from './routes/updates.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { findDeviceByHash, get, hash, redact } from './store.js';
import { registerTerminalServer } from './terminal.js';
import { registerWorkspaceRoutes } from './workspace.js';

const DEFAULT_BODY_LIMIT = 1024 * 1024;
const gzipAsync = promisify(gzip);

function dashboardWsConnectSrc(req: any): string {
  const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
  if (configured) {
    try {
      const parsed = new URL(configured);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.host) {
        const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
        return `${wsProto}//${parsed.host}`;
      }
    } catch {}
    return '';
  }
  const host = req.headers?.host;
  if (typeof host === 'string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(?:[1-9]\d{0,4}))?$/i.test(host)) {
    const port = host.match(/:(\d+)$/)?.[1];
    if (!port || Number(port) <= 65535) {
      const wsProto = tlsCertPath() || req.protocol === 'https' ? 'wss:' : 'ws:';
      return `${wsProto}//${host}`;
    }
  }
  return '';
}

export async function createApp() {
  const app = Fastify({
    logger: false,
    forceCloseConnections: true,
    bodyLimit: DEFAULT_BODY_LIMIT,
    // Trust only explicitly configured proxy addresses/CIDRs, never arbitrary
    // forwarded headers. The proxy must overwrite client-supplied headers.
    // Documented contract: ORCHESTRA_* takes precedence, legacy RELAY_* is the fallback.
    trustProxy: (process.env.ORCHESTRA_TRUST_PROXY || process.env.RELAY_TRUST_PROXY || '').split(',').map(s => s.trim()).filter(Boolean),
    ...(tlsCertPath()
      ? { https: { cert: readFileSync(tlsCertPath()!), key: readFileSync(tlsKeyPath()!) } }
      : {})
  });

  registerTerminalServer(app);
  registerDeploymentIngress(app);

  app.setErrorHandler((err: any, req, reply) => {
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const limit = req.routeOptions.bodyLimit / (1024 * 1024);
      console.warn(`413 ${req.method} ${req.routeOptions.url || 'unmatched'} (limit ${limit} MiB)`);
      return reply.code(413).send({
        error: `Request exceeds the ${limit} MiB limit for the entire encoded body. Send less data, remove attachments or resize images before retrying.`
      });
    }
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: redact(err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')) });
    }
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    // Only intentionally exposed client errors may be returned; unexpected failures
    // can contain command output, filesystem paths, credentials, or other internals.
    const message = status < 500 && typeof err.message === 'string' ? redact(err.message) : 'Internal server error';
    return reply.code(status).send({ error: message });
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY')
      .header(
        'Content-Security-Policy',
        (() => {
          const wsSrc = dashboardWsConnectSrc(req);
          return `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' blob:${wsSrc ? ` ${wsSrc}` : ''}; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'`;
        })()
      );
    if (req.method === 'HEAD' || reply.statusCode === 304 || reply.hasHeader('content-encoding')) return payload;
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) return payload;
    const ct = String(reply.getHeader('content-type') || '');
    if (!/^(application\/json|text\/(?!event-stream)|application\/javascript|text\/css)/i.test(ct)) return payload;
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.isBuffer(payload) ? payload : null;
    if (!buf || buf.length < 1024) return payload;
    reply.header('Content-Encoding', 'gzip');
    reply.header('Vary', 'Accept-Encoding');
    reply.removeHeader('content-length');
    return gzipAsync(buf);
  });

  const authenticate = async (req: any, reply: FastifyReply) => {
    const route = req.routeOptions?.url || req.url.split('?')[0];
    if (!route.startsWith('/api/') || ['/api/health', '/api/setup', '/api/redeem', '/api/mcp'].includes(route)) return;
    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : undefined;
    const raw = bearer;
    const d = raw ? findDeviceByHash(hash(raw)) : undefined;
    const u = d && get('users', d.userId);
    if (!u || u.disabled) return reply.code(401).send({ error: 'Sign in with a device invitation.' });
    req.user = u;
    req.device = d;
  };
  // Reject anonymous uploads before buffering large bodies. Recheck at dispatch
  // as usual in case the device was revoked during a slow upload.
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.bodyLimit > DEFAULT_BODY_LIMIT) return authenticate(req, reply);
  });
  app.addHook('preHandler', authenticate);

  const ctx = createAppContext();
  app.addHook('onClose', async () => {
    ctx.changeRefreshAt.clear();
  });

  registerWorkspaceRoutes(app);
  registerProjectConversationRoutes(app);
  registerChangePipelineRoutes(app);
  registerPlannedChangeRoutes(app);

  registerCoreRoutes(app, ctx);
  registerAccessRoutes(app, ctx);
  registerMcpRoutes(app, ctx);
  registerFindingRoutes(app, ctx);
  registerProjectRoutes(app, ctx);
  registerRepoRoutes(app, ctx);
  registerProjectSetupRoutes(app, ctx);
  registerChangeRoutes(app, ctx);
  registerJobRoutes(app, ctx);
  registerProviderRoutes(app, ctx);
  registerDeploymentRoutes(app, ctx);
  registerConsoleRoutes(app, ctx);
  registerSelfRoutes(app, ctx);
  registerUpdateRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);

  const distRoot = resolve('dist');
  if (existsSync(distRoot)) {
    await app.register(fastifyStatic, {
      root: distRoot,
      setHeaders(reply, filePath) {
        const rel = relative(distRoot, filePath);
        if (rel === 'sw.js') {
          reply.header('Content-Type', 'application/javascript; charset=utf-8');
          reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (rel === 'manifest.webmanifest') {
          reply.header('Content-Type', 'application/manifest+json; charset=utf-8');
          reply.header('Cache-Control', 'no-cache');
        } else if (rel === 'index.html') {
          reply.header('Cache-Control', 'no-cache');
        }
      }
    });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    reply.header('Cache-Control', 'no-cache');
    return reply.sendFile('index.html');
  });
  return app;
}
